import { cleanup, harness, manifest, original, root } from './observe-harness.mjs'
import { after, test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'

after(cleanup)
const { selectPage } = await import('../lib/observe/views.mjs')
const { createSketch, sketchBytes, statesOf, distinctness } = await import('../lib/observe/sketch.mjs')
const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0)
const real = (name, fn) => test('RC8 explore: ' + name, { skip: missing && 'requires FFmpeg' }, fn)
async function movie(t, name) {
  const h = await harness(); t.after(h.stop)
  h.services.attachments.imageLimits.mediaTypes = ['image/png']
  const path = join(root, name + '.mp4')
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=20:d=1',
    '-vf', 'select=not(between(n\\,3\\,6))', '-fps_mode', 'passthrough', '-c:v', 'mpeg4', '-bf', '2', path],
  { windowsHide: true, timeout: 20000 })
  const source = await manifest(name, { items: [{ kind: 'video', ...await original(name, 'clip.mp4', await readFile(path)) }] })
  return { h, source, id: await h.ready(source) }
}

const hints = { fields: ['explore'] }, inspect = { fields: ['explore', 'frames'], board: true }
real('navigation is not delivery; repeat, gaps and non-preview recall stay independent', async t => {
  const { h, id } = await movie(t, 'navigate8')
  const first = (await h.page(id, hints)).explore
  assert.equal(first.displayed, 16)
  assert.equal(first.at.length, 6)
  assert.equal(first.priorFullView, 0)
  assert.deepEqual((await h.page(id, hints)).explore, first)
  await h.page(id, { at: first.at, crop: [.25, .25, .5, .5], board: true })
  const seen = new Set()
  for (const size of [6, 6, 4]) {
    const { explore, frames, images } = await h.page(id, inspect)
    if (!seen.size) assert.deepEqual(explore, first)
    assert.equal(explore.priorFullView, seen.size)
    assert.equal(images.length, 1)
    assert.equal(frames.length, size)
    assert.deepEqual(frames.map(f => f.requested), explore.at)
    assert.equal(explore.reasons.length, size)
    for (const f of frames) {
      assert.ok(f.start <= f.requested && f.requested < f.end && f.image === 1)
      assert.ok(!seen.has(f.pts)); seen.add(f.pts)
    }
  }
  const last = await h.page(id, inspect)
  assert.equal(last.explore.priorFullView, 16)
  assert.deepEqual(last.explore.at, [])
  assert.equal(last.explore.gap, undefined)
  assert.equal(last.images.length, 0)
  const { coverage } = await h.page(id, { fields: ['coverage'] })
  assert.equal(coverage.acquired[0].returned, 16)
  assert.equal(coverage.acquired[0].fullNonPreview, 0)
  assert.equal((await h.page(id, { at: first.at, clean: true })).frames.length, 6)
})

real('VFR held frame, subwindow and cursor continuation bind to a single frozen plan', async t => {
  const { h, id } = await movie(t, 'held8')
  const { frames: [held], explore } = await h.page(id, { ...inspect, span: [.19, .21] })
  assert.equal(held.start, .1)
  assert.equal(held.requested, .19)
  assert.deepEqual(explore.at, [.19]); assert.deepEqual(explore.paths, [])
  assert.equal(explore.shifts, undefined)
  h.services.attachments.imageLimits.maxImagesPerMessage = 2
  const page = await h.page(id, { ...inspect, board: false, span: [.37, .87] })
  const plan = page.explore
  assert.equal(page.frames.length, 2)
  assert.ok([...plan.at, ...plan.paths.flatMap(e => e.at)].every(t => .37 <= t && t < .87))
  assert.equal(plan.priorFullView, 0)
  const full = await h.page(id, inspect)
  assert.equal(full.explore.priorFullView, 3)
  const next = await h.page(id, { cursor: page.cursor })
  assert.deepEqual(next.explore, plan)
  assert.deepEqual(next.frames.map(f => f.requested), plan.at.slice(2, 4))
  const again = await h.page(id, { cursor: page.cursor })
  assert.deepEqual(again.frames.map(f => f.ref), next.frames.map(f => f.ref))
})

real('reject ambiguous choices before approval or attachment creation', async t => {
  const { h, id } = await movie(t, 'errors8'), before = h.approvals.length
  for (const view of [
    { ...hints, crop: [0, 0, 1, 1] }, { ...hints, span: [0, 1.01] }, { ...hints, board: true },
    { ...hints, at: [.1] }, { ...inspect, frames: 'all', span: [0, 1] }, { board: true, items: [1], emphasis: 1 },
    { fields: ['frames', 'concordance'], at: [.2] }, { fields: ['concordance'], at: [1] },
    { picks: [{ item: 1 }] }, { picks: [{ at: 1 }] }, { picks: [{ at: .1, x: 1 }] },
    { picks: [{ at: .1, crop: [.5, .5, .51, .5] }] }, { picks: [], at: [.1] },
    { picks: [{ at: .1 }], crop: [0, 0, 1, 1] }, { picks: Array(33).fill({ at: .2 }) },
  ]) assert.equal((await h.call({ action: 'read', id, view })).code, 'INVALID_VIEW', JSON.stringify(view))
  assert.equal(h.approvals.length, before)
  h.services.approval.request = () => 'rejected'
  assert.equal((await h.call({ action: 'read', id, view: inspect })).code, 'APPROVAL_REJECTED')
  assert.equal(h.saved.size, 0)
})

test('RC8 picks: no sparse, cross-kind or ambiguous multi-item positions', () => {
  const image = { kind: 'image', main: { meta: {} } }
  const video = { kind: 'video', main: { meta: { videoStart: .1, videoEnd: .6 } } }
  const snapshot = { items: [image, video] }
  const select = picks => selectPage(snapshot, { action: 'read', view: { picks } }, true)
  for (const bad of [Array(3), [{ item: 1, at: 0 }], [{ item: 2 }], [{ item: 2, at: 0 }], [{ item: 3 }],
    [{ item: 1, crop: [0, , .3, .4] }], [{ item: 1, crop: [.1, .1, 0, .7] }]]) {
    assert.throws(() => select(bad), { code: 'INVALID_VIEW' })
  }
  assert.throws(() => select([{ at: .23 }]), { code: 'AMBIGUOUS_ITEM' })
  assert.deepEqual(select([{ item: 2, at: .23 }, { item: 1 }]).visual.list.map(e => e.item), [2, 1])
})

test('RC8 sketch: bounded on long streams, no borrowed buffer, consecutive input only', () => {
  const count = 2000, c = { count, first: 0, end: count, points: Float64Array.from({ length: count }, (_, i) => i) }
  const writer = createSketch(c), y = new Uint8Array(96 * 54), error = new Float32Array(144)
  for (let i = 0; i < count; i++) {
    y.fill(i % 255); error.fill((i * 7) % 61); writer.push(i, y, i ? error : undefined)
  }
  y.fill(0); error.fill(0)
  const data = writer.finish(), states = statesOf(data, 0, count)
  assert.ok(data.byteLength <= sketchBytes && states.length > 144)
  const rank = distinctness(states, new Set([states[0].i]))
  assert.ok(rank.weight(states[0].i) < 1)
  for (const [k, s] of states.entries()) {
    if (k) assert.ok(states[k - 1].i < s.i)
    assert.ok(s.vector.every(v => v === s.i % 255))
  }
  assert.throws(() => createSketch(c).finish(), RangeError)
  assert.throws(() => createSketch(c).push(1, y), RangeError)
})

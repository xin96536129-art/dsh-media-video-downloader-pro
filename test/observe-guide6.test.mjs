import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { root, harness, original, manifest, cleanup } from './observe-harness.mjs'

after(cleanup)
const { coverage, guide, recordPage } = await import('../lib/observe/navigate.mjs')
const { frameAt, seconds, pointAt } = await import('../lib/observe/clock.mjs')
const { createMovement, movementAt } = await import('../lib/observe/movement.mjs')

function movie(count, boundaries = [0], points, item = 1) {
  const c = { count, num: 1, den: 1000, origin: [0, 48000], first: points?.[0] ?? 300,
    end: points?.[count] ?? 300 + 40 * count, ...(points ? { points } : { runs: [[0, 300, 40]] }) }
  return { item, kind: 'video', main: { meta: { videoClock: c, videoStart: c.first / 1000, videoEnd: c.end / 1000,
    duration: c.end / 1000 + 2 } }, analysis: { boundaries,
    video: { decoded: count, pairs: count - 1, changedPairs: count - 1 } } }
}

function positions(p) {
  const c = p.main.meta.videoClock
  const indices = guide(p).map(t => frameAt(c, t))
  assert.equal(indices.length, Math.min(c.count, 6))
  let first = 0
  for (const i of [...indices, c.count]) {
    assert.ok(i >= first && i <= c.count)
    assert.ok((pointAt(c, i) - pointAt(c, first)) * 5 <= c.end - c.first)
    first = i + 1
  }
  return indices
}

test('six guide positions span bursts at either end, preserve a feasible one-frame insert, and respect held VFR frames', () => {
  const burst = positions(movie(1500, [0, 3, 5, 6, 7, 9, 11, 13, 14, 16]))
  assert.ok(burst.some(i => i < 16))
  const tail = movie(1500, [0, 1460, 1471, 1475, 1479, 1491])
  tail.analysis.video.changedPairs = 5
  tail.analysis.motion = { kind: new Uint8Array(1500) }
  for (const i of tail.analysis.boundaries.slice(1)) tail.analysis.motion.kind[i] = 1
  assert.ok(positions(tail).some(i => i >= 1460))
  assert.ok(positions(movie(500, [0, 174, 175, 335])).includes(174))
  assert.deepEqual(positions(movie(4)), [0, 1, 2, 3])
  const vfr = movie(9, [0], [300, 301, 303, 305, 306, 10000, 10010, 10015, 10025, 10028])
  assert.ok(positions(vfr).includes(4))
  // Even a dense cut list needs only a few binary lookups per anchor.
  let probes = 0
  const many = new Proxy({ length: 2_000_000 }, { get: (target, key) => key === 'length' ? target.length : (++probes, Number(key)) })
  positions(movie(2_000_000, many))
  assert.ok(probes < 1500)
})

function mark(snapshot, indices, { item = 1, preview = false, crop = false } = {}) {
  const c = snapshot.items[item - 1].main.meta.videoClock
  const at = i => seconds(c, pointAt(c, i))
  const frames = indices.map((index, i) => ({ item, index, start: at(index), end: at(index + 1), image: i + 1,
    sourceBox: [0, 0, crop ? 32 : 96, 54], ref: `F~${String(index).padStart(16, '0')}`,
    ...(crop && { areaRef: `F~${String(index).padStart(16, '1')}` }) }))
  recordPage(snapshot, { chosen: ['frames'], view: { preview } }, { frames }, indices)
}

test('display gap uses duration, not frame count; no audio lead/tail, crop or preview inflation, or receipt claim', () => {
  const p = movie(7, [0], [10, 12, 13, 14, 15, 1100, 1112, 1125])
  const snapshot = { items: [p], missing: [] }
  const summary = until => coverage(snapshot, 0, until).value.acquired[0]
  assert.deepEqual(summary().longestUnreturned, { span: [0.01, 1.125], first: 0, frames: 7 })
  recordPage(snapshot, { chosen: ['timeline'], map: 'timeline', view: {} }, { timeline: { item: 1, span: [0, 3] } })
  assert.equal(summary().returned, 0)
  mark(snapshot, [1, 2])
  mark(snapshot, [1, 5], { crop: true })
  mark(snapshot, [4, 4], { preview: true })
  const before = summary()
  assert.deepEqual([before.frames, before.pairs, before.returned, before.fullNonPreview, before.cropped, before.preview], [7, 6, 4, 2, 2, 1])
  assert.deepEqual(before.longestUnreturned, { span: [1.112, 1.125], first: 6, frames: 1 })
  assert.deepEqual(before.longestWithoutFull, { span: [0.014, 1.125], first: 3, frames: 4 })
  mark(snapshot, [0, 3, 4, 5, 6])
  assert.deepEqual(summary(4), before)
  assert.equal(summary().longestUnreturned, null)
  assert.equal(summary().longestWithoutFull, null)
  assert.equal(coverage(snapshot).value.modelReceipt, 'unknown')
  assert.equal(coverage(snapshot).value.interpretation, 'unknown')
})

test('coverage continuation fits the envelope, neither drops nor repeats items or evidence pages, and freezes its prefix', () => {
  // Intentionally consume ~15k of the envelope to exercise shortening even
  // with the short, deterministic refs used by this test ledger.
  const snapshot = { items: Array.from({ length: 25 }, (_, i) => movie(2_000_000, [0], undefined, i + 1)),
    missing: Array(760).fill('synthetic:missing') }
  for (let i = 0; i < 9; i++) mark(snapshot, [0, 1, 2, 3, 4, 5], { item: i + 1, preview: true, crop: true })
  const pages = [], items = []
  let part = coverage(snapshot)
  assert.ok(part.next < 6, 'forced a shorter first page')
  mark(snapshot, [12], { item: 25 })
  for (;;) {
    assert.ok(JSON.stringify(part.value).length <= 22000)
    pages.push(...part.value.pages.map(p => p.page))
    items.push(...part.value.acquired)
    if (part.next === undefined) break
    part = coverage(snapshot, part.next, part.until)
  }
  assert.deepEqual(pages, Array.from({ length: 9 }, (_, i) => i + 1))
  assert.deepEqual(items.map(p => p.item), Array.from({ length: 25 }, (_, i) => i + 1))
  assert.equal(items.at(-1).returned, 0)
})

const W = 96, H = 54, pixels = W * H
const blocks = seed => Uint8Array.from({ length: pixels }, (_, p) => {
  const x = p % W, y = Math.floor(p / W)
  return 45 + ((Math.imul((x >> 1) + 73 * (y >> 1) + 117 * seed, 0x6c8e9cf5) >>> 24) % 160)
})

test('a single textured hue insert keeps both cut edges; persistent layout only tempers repeated changes', () => {
  const gray = blocks(34), levels = [0, 60, 0, 0, 60, 0, 60, 0, 60, 0]
  const s = createMovement({ count: levels.length, width: W, height: H })
  levels.forEach((v, index) => {
    const colorDelta = index ? Math.abs(v - levels[index - 1]) : 0
    s.push({ index, gray, width: W, height: H, changed: colorDelta ? 6 : 0, delta: 0,
      colorDelta, colorBackDelta: index >= 2 ? Math.abs(v - levels[index - 2]) : 0 })
  })
  const data = s.finish()
  for (const i of [1, 2]) assert.equal(movementAt(data, i).cutCandidate, true)
  for (let i = 4; i < levels.length; i++) {
    const edge = movementAt(data, i)
    assert.equal(edge.kind, 'change')
    assert.equal(edge.repeatedLayout, true)
    assert.equal(edge.score, 60)
  }
})

test('common luma texture does not erase edits between independent chroma layouts or when two-step evidence is missing', () => {
  // Chroma cards: put a high value in one of three equal regions, low in
  // the other two. All distinct cards have the same L1 distance, including
  // two frames apart. Equal adjacent scores alone do not prove a strobe.
  const gray = blocks(29)
  for (const withBack of [true, false]) {
    const s = createMovement({ count: 10, width: W, height: H })
    for (let index = 0; index < 10; index++) s.push({ index, gray, width: W, height: H,
      changed: index ? 4 : 0, delta: 0, colorDelta: index ? 60 : 0,
      ...(withBack && { colorBackDelta: index >= 2 ? 60 : 0 }) })
    const data = s.finish()
    for (let i = 1; i < 10; i++) assert.equal(movementAt(data, i).kind, 'cut')
  }
})

test('a shared tinted surround must not hide conflicting texture in a changed area', () => {
  const s = createMovement({ count: 8, width: W, height: H })
  const gray = blocks(62)
  let seed = 513
  for (let index = 0; index < 8; index++) {
    const prev = gray.slice()
    for (let y = 0; y < 24; y++) for (let x = 0; x < 30; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      gray[y * W + x] = seed >>> 24
    }
    const delta = index ? gray.reduce((n, v, i) => n + Math.abs(v - prev[i]), 0) / pixels : 0
    s.push({ index, gray, width: W, height: H, changed: index ? 6 : 0, delta, colorDelta: index ? 75 : 0, colorBackDelta: 0 })
  }
  const data = s.finish()
  for (let i = 1; i < 8; i++) assert.equal(movementAt(data, i).kind, 'cut')
})

const skip = ['ffmpeg', 'ffprobe'].some(exe => spawnSync(exe, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
test('same lossless source: dense effects retain every change, a real layout cut and re-readable coverage gaps',
  { skip: skip && 'requires FFmpeg and ffprobe' }, async t => {
    const h = await harness()
    t.after(h.stop)
    const file = join(root, 'layout.mp4'), count = 80, cut = 39
    const data = Buffer.alloc(count * pixels * 3, 128)
    for (let i = 0; i < count; i++) {
      const y = blocks(i < cut ? 17 : 88)
      const at = i * pixels * 3
      data.set(i & 1 ? y.map(v => Math.round(108 + v * 0.5)) : y, at)
      data.fill(i & 1 ? 204 : 55, at + pixels, at + 2 * pixels)
    }
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-s', '96x54',
      '-r', '25', '-i', 'pipe:0', '-c:v', 'libx264', '-qp', '0', '-bf', '0', '-g', '20', '-threads', '1', file],
    { input: data, windowsHide: true, timeout: 20000 })
    const main = await original('layout', 'video.mp4', await readFile(file))
    const id = await h.ready(await manifest('layout', { items: [{ kind: 'video', ...main }] }))
    const filtered = await h.page(id, { fields: ['changes'], events: ['cut'] })
    assert.deepEqual(filtered.changes.entries.map(e => e.index), [cut])
    const all = []
    let page = await h.page(id, { fields: ['changes'] })
    for (;;) {
      all.push(...page.changes.entries)
      if (!page.cursor) break
      page = await h.page(id, { cursor: page.cursor })
    }
    assert.deepEqual(all.map(e => e.index), Array.from({ length: count - 1 }, (_, i) => i + 1))
    assert.ok(all.every(e => e.index === cut || e.repeatedLayout))
    const shots = await h.page(id, { fields: ['shots'] })
    assert.deepEqual(shots.shots.entries.map(s => s.first), [0, cut])
    const nav = await h.page(id)
    assert.equal(nav.frames.length, 6)
    const { coverage: report } = await h.page(id, { fields: ['coverage'] })
    const { longestUnreturned: gap, returned, unreturned } = report.acquired[0]
    assert.deepEqual([returned, unreturned], [6, count - 6])
    assert.ok(gap.frames <= count / 5)
    const result = await h.page(id, { items: [1], span: gap.span, frames: 'all', clean: true })
    assert.equal(result.frames[0].index, gap.first)
    assert.equal(result.version, nav.version)
    assert.equal(result.frames[0].start, gap.span[0])
  })

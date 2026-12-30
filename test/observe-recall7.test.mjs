import assert from 'node:assert/strict'
import { ChildProcess, execFileSync, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, harness, manifest, original, root } from './observe-harness.mjs'

after(cleanup)
const { inspectMedia, readFrames } = await import('../lib/observe/visual.mjs')
const { pointAt } = await import('../lib/observe/clock.mjs')
const opts = { ff: 'ffmpeg', ffprobe: 'ffprobe', limit: 6, labelPrefix: 'AE012345-B123-', shareIdentity: true }
const missing = [opts.ff, opts.ffprobe].some(exe => spawnSync(exe, ['-version'], { windowsHide: true }).status !== 0)
const real = (name, fn) => test(name, { skip: missing && 'requires FFmpeg and ffprobe' }, fn)
const ff = (args, input) => execFileSync(opts.ff, ['-nostdin', '-hide_banner', '-v', 'error', ...args],
  { input, windowsHide: true, timeout: 20000, maxBuffer: 16 << 20 })
function clip(name) {
  const file = join(root, name + '.mp4')
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=25:d=0.4', '-vf', 'select=not(between(n\\,2\\,5))',
    '-c:v', 'mpeg4', '-bf', '2', '-g', '75', '-fps_mode', 'passthrough', '-output_ts_offset', '1.75', file])
  return file
}
const inspect = file => inspectMedia(file, { kind: 'video', ffprobe: opts.ffprobe })
const read = (file, meta, view) => readFrames(file, meta, { ...opts, ...view })
const pixels = (source, filter) => ff(['-noautorotate', '-i', Buffer.isBuffer(source) ? 'pipe:0' : source,
  '-vf', filter, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], Buffer.isBuffer(source) ? source : undefined)

// Observe only the real image encodes. Decoding an image for the oracle or
// scanning a new object must not increment the count under test.
function observe(t, onSpawn) {
  const orig = ChildProcess.prototype.spawn, counts = []
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    const status = orig.call(this, options)
    const { args } = options
    if (args.includes('image2pipe')) {
      counts.push(+args[args.indexOf('-frames:v') + 1])
      if (onSpawn) this.once('spawn', () => onSpawn(this))
    }
    return status
  })
  return counts
}

// Reuse one block to exercise the real aggregate pipe limit and child close
// path without allocating 49 MiB or relying on an oversized source file.
function overflowPipe(child) {
  const block = Buffer.alloc(1 << 20)
  for (let i = 0; i < 49; i++) child.stdout.emit('data', block)
}

real('one decode for an out-of-order VFR run; original slots, PTS, odd crops and label pixels survive', async t => {
  const file = clip('positions'), meta = await inspect(file), c = meta.videoClock
  const crop = [0.09375, 0.1, 0.3125, 0.5], at = [0.399, 0.2, 0.24, 0.04, 0], slots = [2, 3, 4, 5, 6]
  const source = pixels(file, 'format=rgba,crop=50:45:15:9:exact=1')
  const counts = observe(t)
  const { frames, next } = await read(file, meta, { at, slots, crop })
  assert.deepEqual(counts, [4])
  assert.equal(next, undefined)
  assert.deepEqual(frames.map(f => f.requested), at)
  assert.deepEqual(frames.map(f => f.label), [2, 3, 4, 3, 6].map(i => opts.labelPrefix + i + '.1'))
  assert.equal(frames[1].data, frames[3].data)
  assert.notEqual(frames[1], frames[3])
  const indices = [5, 1, 2, 1, 0]
  for (const [i, f] of frames.entries()) {
    assert.deepEqual(f.sourceBox, [15, 9, 50, 45])
    assert.equal(f.pts, pointAt(c, indices[i]))
    const body = pixels(f.data, `format=rgba,crop=50:45:0:${f.labelHeight}:exact=1`)
    const pos = indices[i] * body.length
    assert.ok(body.equals(source.subarray(pos, pos + body.length)))
    const slot = i === 3 ? 3 : slots[i]
    const single = await read(file, meta, { at: [at[i]], crop, labelPrefix: `${opts.labelPrefix}${slot}.` })
    assert.ok(f.data.equals(single.frames[0].data))
  }
  const query = { span: [0.1, 0.35], step: 0.1, limit: 2, clean: true }
  const first = await read(file, meta, query)
  assert.deepEqual(first.frames.map(f => f.requested), [0.1, 0.2])
  assert.equal(first.frames[0].data, first.frames[1].data)
  assert.equal(first.next, 2)
  const last = await read(file, meta, { ...query, offset: first.next })
  assert.deepEqual(last.frames.map(f => f.requested), [0.3])
  assert.equal(last.next, undefined)
})

real('refs stay scoped to the edition and exact crop; delivery budget paginates in request order', async t => {
  const h = await harness()
  t.after(h.stop)
  const bytes = await readFile(clip('refs')), crop = [0, 0, 1, 1]
  const id = await h.ready(await manifest('recall', { items: [
    { kind: 'video', ...await original('recall', 'a.mp4', bytes) },
    { kind: 'video', ...await original('recall', 'b.mp4', bytes) },
  ] }))
  const direct = await h.page(id, { items: [1], at: [0.399, 0.2, 0.24, 0.04], crop })
  const [a, b, c, repeat] = direct.frames
  const [twin] = (await h.page(id, { items: [2], at: [0.24], crop })).frames
  assert.notEqual(c.areaRef, twin.areaRef)
  assert.deepEqual([b.image, b.ref, b.label], [repeat.image, repeat.ref, repeat.label])
  const refs = [a.ref, b.ref, a.ref, b.areaRef, c.areaRef, twin.areaRef]
  let overflow = false
  const counts = observe(t, child => {
    if (!overflow) return
    overflow = false
    overflowPipe(child)
  })
  const grouped = await h.page(id, { refs })
  // Only the two distinct uncropped positions are cold. Both explicit
  // crop groups were rendered above, under their respective item leases.
  assert.deepEqual(counts, [2])
  assert.deepEqual(grouped.frames.map(f => f.item), [1, 1, 1, 1, 1, 2])
  assert.deepEqual(grouped.frames.map(f => f.image), [1, 2, 1, 3, 4, 5])
  assert.deepEqual(grouped.frames.map(f => f.areaRef ?? f.ref), refs)
  assert.deepEqual(grouped.frames.map(f => f.label.slice(-3)), ['1.1', '2.1', '1.1', '4.1', '5.1', '6.1'])
  // Calibrate the exact byte cap on an explicit full crop so the following
  // unqualified read is still cold and exercises the real pipe overflow.
  const same = await h.page(id, { refs: [a.ref, b.ref, a.ref, c.ref], clean: true, crop })
  h.services.attachments.imageLimits.maxMessageImageBytes = same.images[0].length + same.images[1].length
  overflow = true
  counts.length = 0
  const head = await h.page(id, { refs: [a.ref, b.ref, a.ref, c.ref], clean: true })
  assert.deepEqual(counts, [3, 1, 1, 1])
  assert.deepEqual(head.frames.map(f => f.ref), [a.ref, b.ref, a.ref])
  assert.deepEqual(head.images, same.images.slice(0, 2))
  const rest = await h.page(id, { cursor: head.cursor })
  assert.deepEqual(rest.frames.map(f => f.ref), [c.ref])
  assert.deepEqual(rest.images, same.images.slice(2))
  assert.equal(rest.cursor, undefined)
  await h.call({ action: 'release', id })
  assert.equal((await h.call({ action: 'read', id, view: { refs } })).code, 'NOT_FOUND')
})

real('only a new refs batch may recover from pipe overflow; no retry on corruption or abort', async t => {
  const file = clip('budgets'), meta = await inspect(file)
  const query = { at: [0.24, 0, 0.24], slots: [4, 5, 6], clean: true }
  const controller = new AbortController()
  let fault = overflowPipe
  const counts = observe(t, child => fault(child))
  const overflow = { code: 'READ_LIMIT', diagnostic: { stage: 'FRAME', reason: 'OUTPUT_BYTES', actual: 49 << 20, limit: 48 << 20 } }
  await assert.rejects(read(file, meta, { ...query, slots: undefined }), overflow)
  await assert.rejects(read(file, meta, { at: [0], slots: [1], clean: true }), overflow)
  fault = child => child.stderr.emit('data', Buffer.from('invalid'))
  await assert.rejects(read(file, meta, query), { code: 'INTEGRITY_FAILED' })
  fault = () => controller.abort()
  await assert.rejects(read(file, meta, { ...query, signal: controller.signal }), { code: 'CANCELED' })
  for (const slots of [[1], [1, 3, 4], [3, 3, 3], [5, 6, 7], [0, 1, 2]]) {
    await assert.rejects(read(file, meta, { ...query, slots }), { code: 'INVALID_VIEW' })
  }
  assert.deepEqual(counts, [2, 1, 2, 2])
})

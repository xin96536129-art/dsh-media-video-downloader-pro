import { cleanup, harness, manifest, original, participant, root, sha } from './observe-harness.mjs'
import assert from 'node:assert/strict'
import { ChildProcess, execFileSync, spawnSync } from 'node:child_process'
import { ReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'

after(cleanup)
const { inspectMedia, readFrames } = await import('../lib/observe/visual.mjs')
const { createReplay, replayBatch } = await import('../lib/observe/replay.mjs')
const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0)
const real = (name, fn) => test(`RC8: ${name}`, { skip: missing && 'requires FFmpeg and ffprobe' }, fn)
const ff = (args, input) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args],
  { input, timeout: 20_000, windowsHide: true, maxBuffer: 16 << 20 })
const rgba = data => ff(['-f', 'image2pipe', '-i', 'pipe:0', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], data)
async function sample(t, name) {
  const file = join(root, name + '.mp4')
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=0.4', '-vf', 'select=not(between(n\\,2\\,5))',
    '-c:v', 'mpeg4', '-bf', '2', '-g', '75', '-fps_mode', 'passthrough', '-output_ts_offset', '1.75', file])
  const h = await harness()
  t.after(h.stop)
  const source = await manifest(name, { items: [{ kind: 'video', ...await original(name, 'v.mp4', await readFile(file)) }] })
  return { file, h, source, id: await h.ready(source) }
}
function count(t) {
  const spawn = ChildProcess.prototype.spawn, calls = []
  t.mock.method(ChildProcess.prototype, 'spawn', function (o) {
    if (o.args.includes('-copyts') && o.args.includes('-frames:v')) calls.push(o.args.at(-2))
    return spawn.call(this, o)
  })
  return calls
}

real('hot PNG uses actual PTS, new page and slot glyphs, and exact crop; returned buffers stay private', async t => {
  const { h, id, file } = await sample(t, 'glyphs')
  const meta = await inspectMedia(file, { kind: 'video', ffprobe: 'ffprobe' })
  const crop = [0.03125, 0.1, 0.125, 0.5], at = [0.04, 0.399, 0.219]
  const calls = count(t)
  const initial = await h.page(id, { at, crop })
  const [a, b, again] = initial.frames
  assert.deepEqual([a.pts, a.image], [again.pts, again.image])
  // A receiver is allowed to retain or modify its own previously delivered data.
  for (const image of initial.images) image.fill(0)
  const hot = await h.page(id, { refs: [b.areaRef, a.areaRef, b.areaRef] })
  assert.deepEqual(calls, ['image2pipe'])
  assert.deepEqual(hot.frames.map(f => f.image), [1, 2, 1])
  assert.deepEqual(hot.frames.map(f => f.pts), [b.pts, a.pts, b.pts])
  assert.notEqual(hot.frames[0].label.slice(0, 14), a.label.slice(0, 14))
  const prefix = hot.frames[0].label.slice(0, 14)
  assert.deepEqual(hot.frames.map(f => f.label), [1, 2, 1].map(n => `${prefix}${n}.1`))
  const oracle = await readFrames(file, meta, { ff: 'ffmpeg', limit: 2, at: [b.start, a.start], slots: [1, 2], crop, labelPrefix: prefix })
  for (const [i, image] of hot.images.entries()) assert.ok(rgba(image).equals(rgba(oracle.frames[i].data)))
  calls.length = 0
  const clean = await h.page(id, { at, crop, clean: true })
  const expected = clean.images.map(sha)
  clean.images[0].fill(0)
  const replay = await h.page(id, { at: [0.21, 0.399], crop, clean: true })
  assert.deepEqual(replay.images.map(sha), expected)
  assert.deepEqual(replay.frames.map(f => f.requested), [0.21, 0.399])
  await h.page(id, { at, crop, preview: true })
  await h.page(id, { at, crop: [0.03126, 0.1, 0.12499, 0.5], clean: true }) // same rounded pixels, distinct area
  assert.equal(calls.length, 3)
  const span = { span: [0.01, 0.2], frames: 'all', clean: true, crop }
  await h.page(id, span)
  await h.page(id, span)
  assert.equal(calls.length, 5, 'continuity proofs still run the full adjacent decoder check')
})

real('replay still requires authorization, byte limits and a fresh full digest; failing verification revokes the edition', async t => {
  const { h, id, source } = await sample(t, 'verify')
  const view = { at: [0.21], clean: true }, request = { action: 'read', id, view }
  const first = await h.page(id, view)
  const another = await h.ready(source)
  const calls = count(t)
  await h.page(another, view)
  await h.page(id, view)
  assert.equal(calls.length, 1, 'even an identical original under a second handle is a cold read')
  assert.equal((await h.call(request, participant())).code, 'NOT_FOUND')
  const allow = h.services.approval.request
  h.services.approval.request = () => 'rejected'
  assert.equal((await h.call(request)).code, 'APPROVAL_REJECTED')
  h.services.approval.request = allow
  const limits = h.services.attachments.imageLimits
  limits.maxImageBytes = first.images[0].length - 1
  assert.equal((await h.call(request)).code, 'READ_LIMIT')
  limits.maxImageBytes++
  const push = ReadStream.prototype.push
  let changed = false
  t.mock.method(ReadStream.prototype, 'push', function (bytes, ...args) {
    // Mutate only the verifier's stream, not metadata or any file on disk.
    if (bytes?.length && !changed && String(this.path).includes('observe-v1-')) {
      bytes[0] ^= 1
      changed = true
    }
    return push.call(this, bytes, ...args)
  })
  assert.equal((await h.call(request)).code, 'INTEGRITY_FAILED')
  assert.ok(changed)
  assert.equal((await h.call(request)).code, 'NOT_FOUND')
  assert.ok((await h.call({ action: 'release', id: another })).ok)
  assert.equal((await h.call({ ...request, id: another })).code, 'NOT_FOUND')
  assert.equal(calls.length, 1)
})

real('aborted or failed delivery never warms the cache; abort on a hot page still wins', async t => {
  const { h, id } = await sample(t, 'abort')
  const request = { action: 'read', id, view: { at: [0.04], clean: true } }
  const save = h.services.attachments.saveImages, calls = count(t)
  const abort = async () => {
    const stop = new AbortController()
    h.services.attachments.saveImages = images => { stop.abort(); return save(images) }
    assert.equal((await h.call(request, h.agent, stop.signal)).code, 'CANCELLED')
    h.services.attachments.saveImages = save
  }
  await abort()
  h.services.attachments.saveImages = () => []
  assert.equal((await h.call(request)).code, 'DELIVERY_FAILED')
  h.services.attachments.saveImages = save
  await h.page(id, request.view)
  await abort()
  assert.equal(calls.length, 3)
  await h.page(id, request.view)
  assert.equal(calls.length, 3)
})

real('bounded raw board input is lossless RGBA, not an encoded preview, and never a full-size read', async () => {
  const file = join(root, 'tiles.mkv')
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=960x540:r=4:d=1,format=rgba,colorchannelmixer=aa=0.5', '-c:v', 'ffv1', file])
  const meta = await inspectMedia(file, { kind: 'video', ffprobe: 'ffprobe' })
  const opts = { ff: 'ffmpeg', labelPrefix: 'TEST-', board: true, clean: true, preview: true, limit: 3, at: [0.75, 0, 0.5] }
  for (const invalid of [{ clean: false }, { preview: false }]) {
    await assert.rejects(readFrames(file, meta, { ...opts, ...invalid }), { code: 'INVALID_VIEW' })
  }
  const { frames } = await readFrames(file, meta, opts)
  const png = await readFrames(file, meta, { ...opts, board: false })
  for (const [i, f] of frames.entries()) {
    assert.deepEqual([f.mediaType, f.width, f.height, f.labelHeight], ['raw/rgba', 640, 360, 0])
    assert.equal(f.data.length, 640 * 360 * 4)
    assert.ok(f.data[3] > 120 && f.data[3] < 135)
    assert.ok(f.data.equals(rgba(png.frames[i].data)))
  }
})

real('1080p still keeps transparent pixels and its full resolution across a new page label', async t => {
  const h = await harness()
  t.after(h.stop)
  const image = ff(['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080,format=rgba,colorchannelmixer=aa=0.5',
    '-frames:v', '1', '-c:v', 'png', '-threads', '1', '-f', 'image2pipe', 'pipe:1'])
  const id = await h.ready(await manifest('large', { items: [{ kind: 'image', ...await original('large', 'original.png', image) }] }))
  const calls = count(t)
  const initial = await h.page(id, { fields: ['frames'] })
  const hot = await h.page(id, { refs: [initial.frames[0].ref] })
  assert.equal(calls.length, 1)
  assert.notEqual(initial.frames[0].label, hot.frames[0].label)
  assert.deepEqual(hot.frames[0].sourceBox, [0, 0, 1920, 1080])
  const pixels = rgba(hot.images[0]).subarray(4 * 1920 * hot.frames[0].labelHeight)
  assert.ok(pixels[3] > 120 && pixels[3] < 135)
  assert.ok(pixels.equals(rgba(image)))
})

test('RC8: global and per-edition byte caps, LRU slots, pending visibility and revocation', async () => {
  const unit = 1 << 20, meta = {}, file = 'fixture'
  const lease = { signal: new AbortController().signal, mediaId: 'one', snapshot: { items: [{ item: 1, main: { meta, file } }] } }
  const pool = createReplay(() => 32 * unit)
  let decodes = 0
  async function read(pts, length = 1, capacity = 32 * unit, defer = false) {
    const scope = pool.scope(lease, capacity), frame = { pts, mediaType: 'image/png', labelHeight: 0 }
    const render = () => replayBatch(file, meta, {}, [frame], 48 * unit, assert.fail, () => {
      decodes++
      frame.data = Buffer.alloc(length, pts)
      return length
    })
    await scope.read(render)
    if (defer) return scope
    scope.finish(true)
  }
  await read(0, 1, 0)
  await read(1, 8 * unit + 1)
  assert.equal(pool.bytes, 0)
  for (let i = 0; i < 48; i++) await read(i)
  await read(0)
  await read(48)
  assert.equal(pool.bytes, 48)
  await read(0)
  assert.equal(decodes, 51)
  await read(1)
  assert.equal(decodes, 52)
  for (let i = 50; i < 54; i++) await read(i, 8 * unit)
  assert.equal(pool.bytes, 24 * unit)
  pool.clear('foreign')
  assert.equal(pool.bytes, 24 * unit)
  pool.clear('one')
  assert.equal(pool.bytes, 0)
  const pending = await read(12, 1, unit, true), before = decodes
  await read(12)
  assert.equal(decodes, before + 1, 'another lease cannot see uncommitted pixels')
  pending.finish(false)
  assert.equal(pool.bytes, 0)
})

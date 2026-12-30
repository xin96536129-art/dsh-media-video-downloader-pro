import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, root } from './observe-harness.mjs'

after(cleanup)
const { inspectMedia, readFrames } = await import('../lib/observe/visual.mjs')
const opts = { ff: 'ffmpeg', ffprobe: 'ffprobe', limit: 3, labelPrefix: 'T-' }
const missing = [opts.ff, opts.ffprobe].some(exe => spawnSync(exe, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
const real = (name, fn) => test(name, { skip: missing && 'requires FFmpeg and ffprobe' }, fn)
const ff = (args, input) => execFileSync(opts.ff, ['-nostdin', '-v', 'error', ...args],
  { input, windowsHide: true, timeout: 20_000, maxBuffer: 16 << 20 })
const read = (file, meta, query) => readFrames(file, meta, { ...opts, ...query })
const rgba = (input, filter = 'format=rgba') => ff(['-noautorotate', '-i', Buffer.isBuffer(input) ? 'pipe:0' : input,
  '-vf', filter, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], Buffer.isBuffer(input) ? input : undefined)
const body = f => rgba(f.data).subarray(f.labelHeight * f.width * 4)

// Read the actual glyphs, not the filename. Binarization tolerates JPEG ringing.
function strip(frame) {
  const pixels = rgba(frame.data)
  assert.equal(pixels.length, frame.width * frame.height * 4)
  const bits = []
  for (let y = 0; y < frame.labelHeight; ++y) {
    for (let x = 0; x < 60; ++x) bits.push(pixels[4 * (frame.width * y + x)] > 128)
  }
  assert.ok(bits.includes(true) && bits.includes(false))
  return bits.map(Number).join('')
}

real('preview is opt-in; repeated VFR points retain exact positions, page offsets and readable labels', async () => {
  const file = join(root, 'vfr.mp4')
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=8:d=1', '-vf', 'select=not(between(n\\,2\\,4))',
    '-fps_mode', 'passthrough', '-c:v', 'mpeg4', '-bf', '2', file])
  const m = await inspectMedia(file, { ...opts, kind: 'video' })
  const at = [0.75, 0.49, 0.75, 0]
  const full = await read(file, m, { at })
  const small = await read(file, m, { at, preview: true })
  const positions = page => page.frames.map(f => [f.requested, f.pts, f.start, f.end, f.sourceBox, f.label])
  assert.equal(small.next, 3)
  assert.deepEqual(positions(small), positions(full))
  assert.deepEqual(small.frames.map(f => f.start), [0.75, 0.125, 0.75])
  for (const [i, frame] of small.frames.entries()) {
    assert.deepEqual([frame.contentWidth, frame.contentHeight, frame.labelHeight], [640, 360, 33])
    assert.ok(frame.data.length < full.frames[i].data.length)
  }
  const labels = small.frames.map(strip)
  assert.deepEqual(labels, full.frames.map(strip))
  assert.notEqual(labels[0], labels[2])
  const last = await read(file, m, { at, preview: true, offset: small.next })
  assert.equal(last.next, undefined)
  assert.equal(last.frames[0].start, 0)
  const [back] = (await read(file, m, { at: [last.frames[0].start], crop: [0, 0, 1, 1] })).frames
  assert.ok(body(back).equals(rgba(file)), 'the entire first video frame must still be recoverable')
  for (const preview of [false, 'true']) {
    const { frames } = await read(file, m, { at, preview })
    assert.ok(frames[0].data.equals(full.frames[0].data))
  }
})

real('JPEG: crop at original pixels before SAR and rotation, then preview; reread the exact area losslessly', async () => {
  const file = join(root, 'portrait.jpg')
  const photo = ff(['-f', 'lavfi', '-i', 'testsrc2=s=1200x800', '-vf', 'setsar=3/2', '-frames:v', '1',
    '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'])
  const exif6 = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex')
  await writeFile(file, Buffer.concat([photo.subarray(0, 2), exif6, photo.subarray(2)]))
  const m = await inspectMedia(file, { ...opts, kind: 'image' })
  const crop = [0.125, 0.25, 0.75, 0.5]
  const [small] = (await read(file, m, { crop, preview: true })).frames
  assert.deepEqual([small.start, small.end, small.sourceBox], [null, null, [300, 100, 600, 600]])
  assert.deepEqual([small.contentWidth, small.contentHeight], [427, 640])
  const [original] = (await read(file, m, { crop })).frames
  assert.deepEqual(original.sourceBox, small.sourceBox)
  assert.deepEqual([original.contentWidth, original.contentHeight, original.mediaType], [600, 900, 'image/png'])
  const transform = 'format=rgba,crop=600:600:300:100:exact=1,scale=900:600:flags=lanczos,transpose=clock'
  assert.ok(body(original).equals(rgba(file, transform)))
  const expected = rgba(file, transform + ',scale=427:640:flags=lanczos')
  const actual = body(small)
  assert.equal(actual.length, expected.length)
  assert.ok(actual.reduce((sum, v, i) => sum + Math.abs(v - expected[i]), 0) / actual.length < 8)
  const tiny = [0, 0, 0.05, 0.05]
  const [area] = (await read(file, m, { crop: tiny, preview: true })).frames
  assert.deepEqual([area.contentWidth, area.contentHeight, area.mediaType], [40, 90, 'image/png'])
  assert.ok(area.data.equals((await read(file, m, { crop: tiny })).frames[0].data))
  await assert.rejects(read(file, m, { crop: [0, 0, 2, 1], preview: true }), { code: 'INVALID_VIEW' })
  await writeFile(file, photo.subarray(0, -2))
  await assert.rejects(read(file, m, { preview: true }), { code: 'INTEGRITY_FAILED' })
})

real('potentially transparent images and video keep alpha, even after downsizing', async () => {
  for (const [kind, name, codec] of [['image', 'alpha.png', 'png'], ['video', 'alpha.mkv', 'ffv1']]) {
    const file = join(root, name)
    ff(['-f', 'lavfi', '-i', 'color=red@0.5:s=1280x512:r=1:d=1,format=rgba', '-c:v', codec, '-frames:v', '1', file])
    const m = await inspectMedia(file, { ...opts, kind })
    const [f] = (await read(file, m, { preview: true, at: kind === 'image' ? undefined : [0] })).frames
    assert.deepEqual([f.contentWidth, f.contentHeight, f.mediaType], [640, 256, 'image/png'])
    const pixels = rgba(f.data)
    assert.equal(pixels[3], 255, 'opaque label')
    assert.ok(Math.abs(pixels.at(-1) - 128) < 3, 'half-transparent picture')
  }
})

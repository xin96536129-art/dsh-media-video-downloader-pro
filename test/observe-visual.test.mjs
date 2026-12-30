import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'vlens-visual-'))
const local = name => join(root, name)
process.env.DSH_HOME = local('home')
process.env.VLENS_WORK_DIR = local('work')
after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
const { inspectMedia, readFrames } = await import('../lib/observe/visual.mjs')
const { page, runMedia } = await import('../lib/observe/clock.mjs')
const opts = { ff: 'ffmpeg', ffprobe: 'ffprobe', limit: 6, labelPrefix: 'Q73A-' }
const missing = [opts.ff, opts.ffprobe].some(exe => spawnSync(exe, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
const real = (name, fn) => test(name, { skip: missing && 'requires FFmpeg and ffprobe' }, fn)
const inspect = (file, kind = 'video') => inspectMedia(file, { ...opts, kind })
const read = (file, meta, query = {}) => readFrames(file, meta, { ...opts, ...query })
const ff = (args, input) => execFileSync(opts.ff, ['-nostdin', '-hide_banner', '-v', 'error', ...args], {
  windowsHide: true, maxBuffer: 40 * 1024 * 1024, input, timeout: 20_000,
})

function clip(name, duration, args = [], size = '160x90', fps = 25) {
  const file = local(name)
  ff(['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=${fps}:d=${duration}`, '-c:v', 'mpeg4', '-bf', '2', '-g', '75',
    '-fps_mode', 'passthrough', ...args, file])
  return file
}

// The oracle decodes sequentially, never seeks, and doesn't use the product's
// clock. Compare actual pixels after stripping only the out-of-band label.
function rgba(input, filter = 'format=rgba') {
  const pipe = Buffer.isBuffer(input)
  return ff(['-noautorotate', '-i', pipe ? 'pipe:0' : input, '-map', '0:v:0', '-vf', filter,
    '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], pipe ? input : undefined)
}

function contents(frames) {
  const { width, height, labelHeight, contentWidth, contentHeight } = frames[0]
  const pixels = rgba(Buffer.concat(frames.map(f => f.data)), `format=rgba,crop=${contentWidth}:${contentHeight}:0:${labelHeight}:exact=1`)
  const bytes = contentWidth * contentHeight * 4
  assert.ok(width >= contentWidth && height === contentHeight + labelHeight)
  assert.equal(pixels.length, bytes * frames.length)
  return frames.map((_, i) => pixels.subarray(i * bytes, (i + 1) * bytes))
}

function compare(frames, source, indexes) {
  assert.equal(frames.length, indexes.length)
  contents(frames).forEach((pixels, i) => {
    const offset = indexes[i] * pixels.length
    assert.ok(pixels.equals(source.subarray(offset, offset + pixels.length)), `wrong pixels at ${frames[i].label}`)
  })
}

test('pagination uses presentation ordinals, not rounded seconds; invalid/ambiguous views fail', () => {
  const videoClock = { count: 3, num: 1, den: 1000, origin: [17, 1000], first: 17, end: 297, runs: [[0, 17, 40], [1, 57, 200], [2, 257, 40]] }
  const m = { videoClock, videoStart: 0, videoEnd: 0.28 }
  const q = params => page(m, { ...opts, ...params })
  assert.deepEqual(q({ at: [0.24, 0.2, 0.2] }).frames.map(f => f.pts), [257, 57, 57])
  assert.deepEqual(q({ at: [0.24, 0.2, 0.2], limit: 1, offset: 1 }), {
    frames: [{ requested: 0.2, pts: 57, start: 0.04, end: 0.24 }], next: 2,
  })
  for (const invalid of [{}, { at: [] }, { at: [NaN] }, { at: [-1] }, { at: [0.28] }, { at: [0], offset: -1 },
    { at: [0], limit: 7 }, { at: [0], all: true }, { at: [0], span: [0, 0.1] }, { span: [0, 0.1] },
    { span: [0, 0.1], step: 0 }, { span: [0, 0.1], step: 0.01, all: true }, { span: [0.28, 0.29], all: true }]) {
    assert.throws(() => q(invalid), { code: 'INVALID_VIEW' })
  }
})

test('block URL, network paths, renamed manifests and animation before invoking a decoder', async () => {
  const denied = file => assert.rejects(inspectMedia(file, { kind: 'video', ffprobe: 'unused' }), err =>
    err.code === 'UNSUPPORTED_MEDIA' && !err.message.includes('secret'))
  for (const file of ['https://example.invalid/secret', 'file:///secret', '//example.invalid/secret', '\\\\server\\secret', 'pipe:0', 'secret.mp4']) await denied(file)
  const manifest = local('secret.mp4')
  for (const content of ['ffconcat version 1.0\nfile secret\n', '#EXTM3U\n#EXTINF:1\nsecret\n', '<MPD><BaseURL>secret</BaseURL></MPD>']) {
    await writeFile(manifest, content)
    await denied(manifest)
  }
  const animated = local('animated.png')
  for (const header of ['47494638396100000000000000', '89504e470d0a1a0a000000006163544c00000000',
    '524946460c00000057454250414e494d00000000']) {
    await writeFile(animated, Buffer.from(header, 'hex'))
    await assert.rejects(inspectMedia(animated, { kind: 'image', ffprobe: 'unused' }), { code: 'UNSUPPORTED_MEDIA' })
  }
})

real('VFR: half-open boundaries, repeated and out-of-order requests, entire intersecting frames, exact step', async () => {
  const file = clip('variable.mp4', 0.4, ['-vf', 'select=not(between(n\\,2\\,5))'])
  const m = JSON.parse(JSON.stringify(await inspect(file)))
  assert.deepEqual([m.duration, m.hasVideo, m.hasAudio, m.width, m.height], [0.4, true, false, 160, 90])
  assert.ok(!JSON.stringify(m).includes('variable.mp4'))
  const oracle = rgba(file)
  const at = [0.24, 0.2, 0, 0.399999, 0.04, 0.2]
  const { frames } = await read(file, m, { at })
  assert.deepEqual(frames.map(f => f.requested), at)
  assert.deepEqual(frames.map(f => [f.start, f.end]), [[0.24, 0.28], [0.04, 0.24], [0, 0.04], [0.36, 0.4], [0.04, 0.24], [0.04, 0.24]])
  assert.deepEqual(frames.map(f => f.label), at.map((_, i) => opts.labelPrefix + (i + 1)))
  assert.ok(!frames[1].data.equals(frames[5].data), 'the repeated image must bear its own label')
  compare(frames, oracle, [2, 1, 0, 5, 1, 1])
  const before = await readdir(root)
  const range = { span: [0.2, 0.36], all: true, limit: 2 }
  const first = await read(file, m, range)
  const second = await read(file, m, { ...range, offset: first.next })
  assert.equal(first.next, 2)
  assert.equal(second.next, undefined)
  compare([...first.frames, ...second.frames], oracle, [1, 2, 3, 4])
  const steps = await read(file, m, { span: [0.1, 0.4], step: 0.1 })
  assert.deepEqual(steps.frames.map(f => f.requested), [0.1, 0.2, 0.3])
  compare(steps.frames, oracle, [1, 1, 3])
  assert.deepEqual(await readdir(root), before, 'no derived image/index files')
})

real('long GOP, nonzero mux origin, B-frame tail and cold random seeks match a full sequential decode', async () => {
  const file = clip('offset.mp4', 15, ['-output_ts_offset', '1.75'], '96x64')
  const m = await inspect(file)
  assert.equal(m.videoClock.first * m.videoClock.num / m.videoClock.den, 1.75)
  assert.deepEqual([m.videoStart, m.duration, m.videoClock.count], [0, 15, 375])
  const { frames } = await read(file, m, { at: [14.9999, 0, 8.999, 9, 3.1] })
  assert.deepEqual(frames.map(f => f.start), [14.96, 0, 8.96, 9, 3.08])
  compare(frames, rgba(file), [374, 0, 224, 225, 77])
  await assert.rejects(read(file, m, { at: [15] }), { code: 'INVALID_VIEW' })
})

real('fMP4: a discontinuous fragment cannot extend the previous image across a known hole', async () => {
  const file = clip('fragments.mp4', 4, ['-movflags', 'frag_keyframe+empty_moov'], '96x64')
  const m = await inspect(file)
  assert.equal(m.videoClock.count, 100)
  const last = await read(file, m, { at: [m.videoEnd - 0.001] })
  compare(last.frames, rgba(file), [99])
  const data = await readFile(file)
  let pos = data.indexOf('tfdt'), count = 0
  while ((pos = data.indexOf('tfdt', pos + 1)) !== -1) {
    assert.equal(data[pos + 4], 1)
    data.writeBigUInt64BE(data.readBigUInt64BE(pos + 8) + BigInt(m.videoClock.den), pos + 8)
    ++count
  }
  assert.ok(count)
  await writeFile(file, data)
  await assert.rejects(inspect(file), { code: 'TIME_UNVERIFIED' })
})

real('silent PCM is present, not absent: embedded tracks preserve a 300 ms offset in either direction', async () => {
  const wav = local('silence.wav'), bytes = Buffer.alloc(16_044)
  bytes.write('RIFF'); bytes.writeUInt32LE(16_036, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16_000, 28)
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(16_000, 40)
  await writeFile(wav, bytes)
  const audio = await inspect(wav, 'audio')
  assert.deepEqual([audio.hasAudio, audio.hasVideo, audio.duration], [true, false, 1])
  const video = clip('unmuxed.mp4', 1, ['-bf', '0'])
  const delayed = local('delayed.mkv'), advanced = local('advanced.mkv')
  ff(['-i', video, '-itsoffset', '0.3', '-i', wav, '-c', 'copy', delayed])
  ff(['-itsoffset', '0.3', '-i', video, '-i', wav, '-c', 'copy', advanced])
  const a = await inspect(delayed), b = await inspect(advanced)
  assert.deepEqual([a.videoStart, a.videoEnd, a.audioStart, a.duration], [0, 1, 0.3, 1.3])
  assert.deepEqual([b.videoStart, b.videoEnd, b.audioStart, b.duration], [0.3, 1.3, 0, 1.3])
  await assert.rejects(read(advanced, b, { at: [0.29] }), { code: 'INVALID_VIEW' })
  await assert.rejects(read(delayed, a, { at: [1.01] }), { code: 'INVALID_VIEW' })
  assert.equal((await read(advanced, b, { at: [0.3] })).frames[0].start, 0.3)
})

real('static PNG, JPEG, EXIF orientation: source-pixel crop, no synthetic time, reject truncation and bad coordinates', async () => {
  const png = local('still.bin'), jpeg = local('rotated.bin')
  const image = ff(['-f', 'lavfi', '-i', 'testsrc=s=127x75', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'])
  await writeFile(png, image)
  const m = await inspect(png, 'image')
  assert.deepEqual([m.duration, m.width, m.height], [0, 127, 75])
  const { frames } = await read(png, m, { crop: [0.1, 0.2, 0.5, 0.6] })
  const [f] = frames
  assert.deepEqual([f.requested, f.start, f.end, f.sourceBox], [null, null, null, [12, 15, 65, 45]])
  assert.equal(f.mediaType, 'image/png')
  compare(frames, rgba(png, 'format=rgba,crop=65:45:12:15:exact=1'), [0])
  await assert.rejects(read(png, m, { at: [0] }), { code: 'INVALID_VIEW' })
  for (const crop of [[-0.1, 0, 1, 1], [0.5, 0, 0.6, 1], [0, 0, 0, 1], [0, NaN, 1, 1], [0, 0, 1]]) {
    await assert.rejects(read(png, m, { crop }), { code: 'INVALID_VIEW' })
  }
  const original = ff(['-i', png, '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'])
  const exif6 = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex')
  await writeFile(jpeg, Buffer.concat([original.subarray(0, 2), exif6, original.subarray(2)]))
  const j = await inspect(jpeg, 'image')
  assert.deepEqual([j.sourceWidth, j.sourceHeight, j.width, j.height, j.rotation], [127, 75, 75, 127, -90])
  const rotated = await read(jpeg, j, { crop: [0, 0, 0.5, 0.5] })
  assert.deepEqual(rotated.frames[0].sourceBox, [0, 37, 64, 38])
  compare(rotated.frames, rgba(jpeg, 'format=rgba,transpose=clock,crop=38:64:0:0:exact=1'), [0])
  await writeFile(png, image.subarray(0, -8))
  await writeFile(jpeg, original.subarray(0, -2))
  for (const file of [png, jpeg]) await assert.rejects(inspect(file, 'image'), { code: 'INTEGRITY_FAILED' })
  await assert.rejects(read(png, m), { code: 'INTEGRITY_FAILED' })
})

real('large comparisons keep their full dimensions as JPEG, original-area re-reads are PNG', async () => {
  const file = clip('large.mp4', 2, ['-bf', '0'], '1280x960', 3)
  const m = await inspect(file)
  const { frames } = await read(file, m, { span: [0, 2], all: true })
  assert.equal(frames.length, 6)
  for (const f of frames) {
    assert.equal(f.mediaType, 'image/jpeg')
    assert.deepEqual([f.width, f.height - f.labelHeight], [1280, 960])
    assert.equal(f.data.readUInt16BE(0), 0xffd8)
    assert.equal(f.data.readUInt16BE(f.data.length - 2), 0xffd9)
  }
  assert.equal(contents([frames[4]])[0].length, 1280 * 960 * 4)
  const reread = await read(file, m, { at: [frames[4].start], crop: [0.5, 0.5, 0.1, 0.1] })
  assert.equal(reread.frames[0].mediaType, 'image/png')
  compare(reread.frames, rgba(file, 'format=rgba,crop=128:96:640:480:exact=1'), [4])
})

real('static WebP without a filename hint; concatenated photographs cannot pass as one static slot', async () => {
  const file = local('item')
  // Self-generated 4x4 lossless navy swatch, including RIFF padding.
  await writeFile(file, Buffer.from('524946461c000000574542505650384c0f0000002f03c00000079059c0fe0722a2ff0100', 'hex'))
  const m = await inspect(file, 'image')
  assert.deepEqual([m.sourceWidth, m.sourceHeight, m.duration], [4, 4, 0])
  compare((await read(file, m)).frames, rgba(file), [0])
  const photo = ff(['-i', file, '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'])
  await writeFile(file, Buffer.concat([photo, photo]))
  await assert.rejects(inspect(file, 'image'), { code: 'INTEGRITY_FAILED' })
})

real('non-square pixels are corrected after source crop; no silent HDR conversion, wrong stream, or bogus labels', async () => {
  const file = clip('sar.mp4', 0.4, ['-vf', 'setsar=2/1'])
  const m = await inspect(file)
  assert.deepEqual([m.sar, m.width, m.height], [[2, 1], 320, 90])
  const [f] = (await read(file, m, { at: [0], crop: [0.5, 0, 0.5, 1] })).frames
  assert.deepEqual([f.sourceBox, f.contentWidth, f.contentHeight], [[80, 0, 80, 90], 160, 90])
  await assert.rejects(inspect(file, 'image'), { code: 'UNSUPPORTED_MEDIA' })
  await assert.rejects(inspect(file, 'audio'), { code: 'UNSUPPORTED_MEDIA' })
  await assert.rejects(read(file, m, { at: [0], labelPrefix: 'bad:field' }), { code: 'INVALID_VIEW' })
  const hdr = clip('hdr.mkv', 0.4, ['-vf', 'setparams=color_trc=smpte2084:color_primaries=bt2020:colorspace=bt2020nc'])
  const h = await inspect(hdr)
  assert.equal(h.hdr, true)
  await assert.rejects(read(hdr, h, { at: [0] }), { code: 'DELIVERY_UNSUPPORTED' })
})

real('abort and output limits terminate child processes; CLI diagnostics remain private', async () => {
  const ac = new AbortController()
  const args = ['-f', 'lavfi', '-i', 'testsrc2=s=32x32:r=1', '-f', 'rawvideo', 'pipe:1']
  const result = runMedia(opts.ff, args, { signal: ac.signal, maxBytes: 1024 * 1024 })
  ac.abort(new Error('secret'))
  await assert.rejects(result, { code: 'CANCELED' })
  await assert.rejects(runMedia(opts.ff, args, { maxBytes: 1 }), { code: 'READ_LIMIT' })
  await assert.rejects(runMedia(opts.ff, ['-invalid-secret-option'], { maxBytes: 1000 }),
    err => err.code === 'INTEGRITY_FAILED' && !err.message.includes('secret'))
})

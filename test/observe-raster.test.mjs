import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { getEventListeners } from 'node:events'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, root } from './observe-harness.mjs'

after(cleanup)
const { scanRaster, scanRegion } = await import('../lib/observe/raster.mjs')
const { rasterLayout, markChanges, regionComparator, thumbnail } = await import('../lib/observe/planes.mjs')
const { inspectMedia } = await import('../lib/observe/visual.mjs')
const missing = ['ffmpeg', 'ffprobe'].some(cmd => spawnSync(cmd, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
const real = (name, run) => test(name, { skip: missing && 'requires FFmpeg and ffprobe' }, run)
const probe = file => inspectMedia(file, { ffprobe: 'ffprobe', kind: 'video' })
const scan = (file, meta, opts) => scanRaster(file, meta, { ff: 'ffmpeg', ...opts })
const region = (file, meta, sourceBox, from = 1, to = meta.videoClock.count) =>
  scanRegion(file, meta, { ff: 'ffmpeg', sourceBox, from, to })
function encode(name, args, input) {
  const file = join(root, name)
  execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', ...args, '-threads', '1', file],
    { windowsHide: true, timeout: 20_000, input })
  return file
}

// A partial tile in both directions, odd chroma dimensions, non-byte-aligned
// block count (4x3) and a final tile that occupies its own last pixel.
const w = 97, h = 65, ySize = w * h
function raw(format, frames, codec = 'ffv1', name = format) {
  return encode(name + '.mkv', ['-f', 'rawvideo', '-pixel_format', format, '-video_size', `${w}x${h}`,
    '-framerate', '25', '-i', 'pipe:0', '-c:v', codec, '-pix_fmt', '+' + format], Buffer.concat(frames))
}

test('masks padding but not alpha, high-byte samples, odd tails or a low bit of a native 10-bit pixel', () => {
  const layout = pixelFormat => rasterLayout({ sourceWidth: w, sourceHeight: h, pixelFormat })
  function changed(format, byte, mask) {
    const { planes, bytes } = layout(format)
    const a = new DataView(new ArrayBuffer(bytes)), b = new DataView(new ArrayBuffer(bytes))
    b.setUint8(bytes - byte, mask)
    const bits = new Uint8Array(2)
    const count = markChanges(planes, a, b, { cols: 4, rows: 3, stride: 2, bits }, 1)
    assert.deepEqual([...bits], [0, count ? 8 : 0])
    assert.equal(regionComparator(layout(format), [96, 64, 1, 1])(a, b), count === 1)
    return count
  }
  assert.equal(changed('bgr0', 1, 255), 0)
  assert.equal(changed('0rgb', 4, 255), 0)
  assert.equal(changed('bgra', 1, 1), 1)
  assert.equal(changed('gbrp', 1, 1), 1)
  assert.equal(changed('gbrap16le', 1, 128), 1)
  assert.equal(changed('yuv420p10be', 2, 4), 0)
  assert.equal(changed('yuv420p10be', 2, 2), 1)
  assert.equal(changed('yuv420p10be', 1, 1), 1)
  for (const format of ['yuv411p', 'yuv440p', 'yuv410p']) assert.equal(changed(format, 1, 1), 1)
  assert.equal(changed('yuva420p10le', 2, 1), 1)
  assert.equal(changed('gray10le', 1, 4), 0)
  assert.equal(changed('gray10le', 2, 1), 1)
  for (const format of ['pal8', 'unknown', 'gbrpf32le', 'yuv420p,scale=3:1', undefined]) {
    assert.throws(() => layout(format), { code: 'UNSUPPORTED_MEDIA' })
  }
  const rgb = layout('gbrp'), frame = new Uint8Array(rgb.bytes)
  frame.fill(255, 2 * ySize) // only red
  assert.equal(thumbnail(rgb)(new DataView(frame.buffer), 0).gray[0], 76)
})

real('FFV1 420/422/444, 8/10-bit: native chroma and luma LSBs, duplicate frames, tile stride and colour reversal', async () => {
  for (const sampling of ['420', '422', '444']) {
    for (const depth of [8, 10]) {
      const format = `yuv${sampling}p${depth === 8 ? '' : '10le'}`
      const sx = sampling === '444' ? 1 : 2, sy = sampling === '420' ? 2 : 1
      const cw = Math.ceil(w / sx), cSize = cw * Math.ceil(h / sy), unit = depth === 8 ? 1 : 2
      const zero = Buffer.alloc((ySize + 2 * cSize) * unit)
      const u = Buffer.from(zero)
      u[(ySize + cSize - 1) * unit] = 1 // bottom-right tile, low bit of U only
      const yv = Buffer.from(u)
      yv[(31 * w + 31) * unit] = 1
      yv[(ySize + cSize + 32 / sy * cw + 32 / sx) * unit] = 1
      const fullU = Buffer.from(zero), fullY = Buffer.from(zero)
      const max = depth === 8 ? 255 : 1023
      for (let i = 0; i < cSize; ++i) fullU.writeUIntLE(max, (ySize + i) * unit, unit)
      for (let i = 0; i < ySize; ++i) fullY.writeUIntLE(max, i * unit, unit)
      const file = raw(format, [zero, zero, u, yv, zero, fullU, zero, fullY])
      const meta = await probe(file)
      const seen = [], result = await scan(file, meta, { maxBytes: 14, onFrame(frame) {
        seen.push({ ...frame, gray: frame.gray.slice() })
      } })
      assert.equal(result.format, format)
      assert.deepEqual([result.cols, result.rows, result.tile, result.stride, result.frames], [4, 3, 32, 2, 8])
      assert.deepEqual([...result.bits], [0, 0, 0, 8, 33, 0, 33, 8, 255, 15, 255, 15, 255, 15], format)
      assert.deepEqual(seen.map(f => f.changed), [0, 0, 1, 2, 3, 12, 12, 12])
      for (const [i, f] of seen.entries()) {
        assert.deepEqual([f.index, f.width, f.height, f.gray.length], [i, 96, 54, 96 * 54])
        assert.ok(f.gray instanceof Uint8Array)
        if (i) {
          const sum = f.gray.reduce((s, v, j) => s + Math.abs(v - seen[i - 1].gray[j]), 0)
          assert.equal(f.delta, sum / f.gray.length)
        }
        assert.ok(f.colorDelta >= 0 && f.colorDelta <= 255)
      }
      assert.deepEqual([seen[0].delta, seen[0].colorDelta, seen[0].colorBackDelta], [0, 0, 0])
      assert.deepEqual([seen[5].delta, seen[5].colorDelta, seen[6].colorBackDelta, seen[7].delta], [0, 127.5, 0, 255])
    }
  }
})

real('lossless grayscale, packed and planar RGB, alpha, and big-endian 16-bit samples use the original byte order', async () => {
  for (const [format, bytes, tail, codec] of [
    ['gray', 1, 1], ['gray16le', 2, 2], ['bgr0', 4, 2], ['bgra', 4, 1], ['gbrp10le', 6, 2],
    ['rgb24', 3, 1, 'png'], ['rgba64be', 8, 1, 'png'], ['gray16be', 2, 1, 'png'], ['ya8', 2, 1, 'png'],
  ]) {
    const a = Buffer.alloc(ySize * bytes), b = Buffer.from(a)
    b[b.length - tail] = 1
    const file = raw(format, [a, b, b, a], codec)
    const result = await scan(file, await probe(file))
    assert.equal(result.format, format)
    assert.deepEqual([...result.bits], [0, 8, 0, 0, 0, 8], format)
  }
})

real('exact odd 4:2:0 region excludes changes in the same tile but includes each overlapping low-bit chroma sample', async () => {
  const cw = 49, ch = 33, frames = [Buffer.alloc((ySize + 2 * cw * ch) * 2)]
  // One known source sample flipped per pair. The final frame is a duplicate.
  for (const [plane, x, y] of [[0, 30, 30], [1, 30, 30], [2, 32, 30], [0, 31, 31], [0, 32, 31], [0, 30, 31],
    [2, 31, 30], [1, 31, 32], [2, 30, 31], [1, 31, 31], [1, 96, 64]]) {
    const sample = plane === 0 ? y * w + x : ySize + (plane - 1) * cw * ch + (y >> 1) * cw + (x >> 1)
    const frame = Buffer.from(frames.at(-1))
    frame[2 * sample] ^= 1
    frames.push(frame)
  }
  frames.push(frames.at(-1))
  const file = raw('yuv420p10le', frames, 'ffv1', 'exact'), meta = await probe(file)
  const box = [31, 31, 1, 1]
  assert.equal((await scan(file, meta)).bits[0], 1) // same tile, outside box
  assert.deepEqual(await region(file, meta, box, 1, 2), Uint8Array.of(0))
  assert.deepEqual(await region(file, meta, box), Uint8Array.of(0x4a, 3)) // pairs 2,4,7,9,10
  assert.deepEqual(await region(file, meta, box, 4, 11), Uint8Array.of(0x69))
  assert.deepEqual(await region(file, meta, [31, 31, 2, 2]), Uint8Array.of(0xde, 3))
  assert.deepEqual(await region(file, meta, [96, 64, 1, 1]), Uint8Array.of(0, 4))
  assert.deepEqual(await region(file, meta, [0, 0, w, h]), Uint8Array.of(255, 7))
  for (const bad of [[], [0, 0, 0, 4], [1, -1, 2, 2], [0, 1.5, 1, 1], [0, 4, 98, 1], [0, 64, 2, 2]]) {
    await assert.rejects(region(file, meta, bad), { code: 'INVALID_VIEW' })
  }
  for (const [from, to] of [[0, 2], [4, 4], [5, 4], [5, 14], [1.5, 3]]) {
    await assert.rejects(region(file, meta, box, from, to), { code: 'INVALID_VIEW' })
  }
  await assert.rejects(scanRegion(file, meta, { signal: AbortSignal.abort(), sourceBox: box, from: 1, to: 2 }), { code: 'CANCELED' })
})

real('packed 4:2:2 separates shared chroma from both luma positions in each pair', async () => {
  for (const format of ['uyvy422', 'yuyv422']) {
    const zero = Buffer.alloc(96 * 64 * 2), chroma = Buffer.from(zero), luma = Buffer.from(zero)
    const order = format.slice(0, 4), other = Buffer.from(zero)
    for (let i = 0; i < zero.length; i += 4) {
      chroma[i + order.indexOf('v')] = 255
      luma[i + order.lastIndexOf('y')] = 255
      other[i + order.indexOf('u')] = 255
    }
    const file = encode(format + '.mov', ['-f', 'rawvideo', '-pixel_format', format, '-video_size', '96x64',
      '-i', 'pipe:0', '-c:v', 'rawvideo', '-pix_fmt', '+' + format], Buffer.concat([zero, chroma, luma, zero, other]))
    const deltas = [], meta = await probe(file)
    const result = await scan(file, meta, { onFrame: f => deltas.push([f.delta, f.colorDelta]) })
    assert.equal(result.format, format)
    assert.deepEqual([...result.bits], [63, 63, 63, 63])
    assert.deepEqual(deltas, [[0, 0], [0, 127.5], [127.5, 127.5], [127.5, 0], [0, 127.5]])
    assert.deepEqual(await region(file, meta, [0, 0, 1, 1]), Uint8Array.of(11))
    assert.deepEqual(await region(file, meta, [1, 0, 1, 1]), Uint8Array.of(15))
  }
})

real('reject transient equal-byte geometry changes between matching first and last frames', async () => {
  const section = size => execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', '-f', 'lavfi',
    '-i', `testsrc2=s=${size}:r=25:d=0.2`, '-threads', '1', '-c:v', 'mpeg4', '-bf', '0', '-g', '1', '-f', 'm4v', 'pipe:1'],
  { windowsHide: true, timeout: 20_000 })
  const a = section('96x64'), b = section('64x96')
  const file = encode('dynamic.mp4', ['-f', 'm4v', '-i', 'pipe:0', '-c', 'copy'], Buffer.concat([a, b, a]))
  const meta = await probe(file)
  assert.equal(meta.videoClock.count, 15)
  await assert.rejects(scan(file, meta), { code: 'INTEGRITY_FAILED' })
  await assert.rejects(region(file, meta, [0, 0, 4, 4], 7, 13), { code: 'INTEGRITY_FAILED' })
})

real('B frames, VFR, nonzero origin and a display matrix retain source geometry and every original PTS', async () => {
  const clip = encode('bframes.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=25:duration=0.5',
    '-vf', 'select=not(between(n\\,2\\,4))', '-fps_mode', 'passthrough', '-c:v', 'mpeg4', '-bf', '2'])
  const mux = ['-c', 'copy', '-output_ts_offset', '1.75', '-metadata', 'title=frame:0    pts:777       pts_time:0\nvlens=1']
  // Older FFmpeg uses a rotate tag; newer releases require an input option.
  let file = encode('tag.mp4', ['-i', clip, '-metadata:s:v:0', 'rotate=90', ...mux])
  let meta = await probe(file)
  if (!meta.rotation) {
    file = encode('matrix.mp4', ['-display_rotation:v:0', '90', '-i', clip, ...mux])
    meta = await probe(file)
  }
  const c = meta.videoClock
  assert.equal(c.first * c.num / c.den, 1.75)
  assert.ok(c.runs.length > 1)
  assert.deepEqual([meta.width, meta.height], [96, 160])
  const before = await readdir(root), calls = []
  const result = await scan(file, meta, { onFrame: f => calls.push(f.index) })
  assert.deepEqual([result.frames, result.cols, result.rows], [10, 5, 3])
  assert.deepEqual(calls, Array.from({ length: 10 }, (_, i) => i))
  assert.deepEqual(await readdir(root), before)
  const bad = structuredClone(meta)
  ++bad.videoClock.runs[1][1]
  await assert.rejects(scan(file, bad), { code: 'TIME_UNVERIFIED' })
  assert.deepEqual(await region(file, meta, [0, 0, 160, 96], 4, 9), Uint8Array.of(31))
  await assert.rejects(region(file, bad, [0, 0, 160, 96], 4, 9), { code: 'TIME_UNVERIFIED' })
  const rescaled = structuredClone(meta)
  rescaled.videoClock.den *= 2
  rescaled.videoClock.runs = c.runs.map(([i, pts, step]) => [i, 2 * pts, 2 * step])
  await assert.rejects(scan(file, rescaled), { code: 'INTEGRITY_FAILED' })
  await assert.rejects(scan(file, { ...meta, sourceWidth: 96, sourceHeight: 160 }), { code: 'INTEGRITY_FAILED' })
  await assert.rejects(scan(file, { ...meta, pixelFormat: 'yuv444p' }), { code: 'INTEGRITY_FAILED' })
})

real('strict limits, safe errors and cancellation at a frame boundary; one source frame requires no bit storage', async () => {
  const one = encode('one.mkv', ['-f', 'lavfi', '-i', 'color=blue:size=32x32', '-frames:v', '1', '-c:v', 'ffv1'])
  const single = await scan(one, await probe(one), { maxBytes: 0 })
  assert.deepEqual([single.frames, single.bits.length], [1, 0])
  const file = encode('local-only.mkv', ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=2', '-c:v', 'ffv1'])
  const meta = await probe(file)
  await assert.rejects(scan(file, meta, { ff: 'no-decoder', maxBytes: 93 }), { code: 'READ_LIMIT' })
  await assert.rejects(scan(file, meta, { ff: join(root, 'absent') }), { code: 'MEDIA_TOOL_UNAVAILABLE' })
  await assert.rejects(scan(file, { ...meta, kind: 'image' }), { code: 'UNSUPPORTED_MEDIA' })
  await assert.rejects(scan(file, { ...meta, pixelFormat: 'unknown' }), { code: 'UNSUPPORTED_MEDIA' })
  await assert.rejects(scan('pipe:0', meta), { code: 'UNSUPPORTED_MEDIA' })
  await assert.rejects(scan(file, meta, { signal: AbortSignal.abort() }), { code: 'CANCELED' })
  const controller = new AbortController(), calls = []
  await assert.rejects(scan(file, meta, { signal: controller.signal, onFrame({ index }) {
    calls.push(index)
    if (index === 2) controller.abort()
  } }), { code: 'CANCELED' })
  assert.deepEqual(calls, [0, 1, 2])
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  await assert.rejects(scan(file, meta, { onFrame() { throw new Error(file) } }), err =>
    err.code === 'INTEGRITY_FAILED' && !err.message.includes(file))
  const extra = structuredClone(meta)
  ++extra.videoClock.count
  await assert.rejects(scan(file, extra), { code: 'TIME_UNVERIFIED' })
})

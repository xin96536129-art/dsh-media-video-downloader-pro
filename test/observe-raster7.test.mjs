import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { getEventListeners } from 'node:events'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, root, sha } from './observe-harness.mjs'

after(cleanup)
const { nativePlan, nativeRoom, packets } = await import('../lib/observe/native.mjs')
const { runLocal } = await import('../lib/observe/clock.mjs')
const { scanRaster } = await import('../lib/observe/raster.mjs')
const { rasterLayout, regionComparator } = await import('../lib/observe/planes.mjs')
const { inspectMedia } = await import('../lib/observe/visual.mjs')
const stub = { demuxer: 'mov', videoCodec: 'h264', sourceWidth: 408, sourceHeight: 218, pixelFormat: 'yuv420p',
  videoClock: { count: 100000, num: 1, den: 90000 } }
const python = await nativePlan(stub, 133416)
const enabled = python && spawnSync(python.python, ['-I', '-B', '-c',
  'import av, numpy, numba; assert av.library_versions["libavcodec"][0]==63'], { cwd: root, windowsHide: true }).status === 0
const missing = ['ffmpeg', 'ffprobe'].some(cmd => spawnSync(cmd, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')

test('no accelerator on small, unsupported or untrusted paths; optional runtime can be disabled', async () => {
  const old = process.env.VLENS_RASTER_PYTHON
  try {
    for (const path of ['off', 'python', './python.exe', '', String.raw`\\unc\folder\python.exe`]) {
      process.env.VLENS_RASTER_PYTHON = path
      assert.equal(await nativePlan(stub, 133416), undefined)
    }
  } finally {
    if (old === undefined) delete process.env.VLENS_RASTER_PYTHON
    else process.env.VLENS_RASTER_PYTHON = old
  }
  for (const diff of [{ videoCodec: 'vp9' }, { sourceWidth: 407 }, { sourceHeight: 64 }, { demuxer: 'pipe' },
    { pixelFormat: 'yuva420p' }, { videoClock: { count: 50 } }]) assert.equal(await nativePlan({ ...stub, ...diff }, 133416), undefined)
  assert.ok(nativeRoom(24_883_200, 6) > nativeRoom(24_883_200, 4))
})

test('peak workload charges exact native plane spans, shared chroma and ignored padding visits', () => {
  const visits = (pixelFormat, box) => regionComparator(rasterLayout({ sourceWidth: 720, sourceHeight: 1280, pixelFormat }), box, true).visits
  const box = [1, 3, 4, 6]
  for (const format of ['yuv420p', 'yuv420p10le', 'yuv420p16be']) assert.equal(visits(format, box), 24 + 2 * 3 * 4)
  for (const format of ['rgba', 'rgb0', 'gbrap16be']) assert.equal(visits(format, box), 4 * 24)
  for (const format of ['yuyv422', 'uyvy422']) assert.equal(visits(format, box), (8 + 2) * 6)
  const wide = [25, 421, 670, 454]
  assert.ok(visits('yuv420p', wide) * 479 < 512_000_000)
  assert.ok(visits('rgba', wide) * 479 > 512_000_000)
})

test('byte-fragmented records validate magic, ordinal, signed PTS, first mask, tail bits, sums and full count', () => {
  const c = { points: [-17, 2049], count: 2 }, layout = rasterLayout(stub)
  function decode(input) {
    const grid = { bits: new Uint8Array(12), cols: 13, rows: 7, stride: 12 }, frames = []
    const stream = packets(layout, c, grid, ({ index, gray, changed }) => frames.push([index, gray[0], changed]))
    for (let p = 0; p < input.length; p += 11) stream.onData(input.subarray(p, p + 11))
    stream.finish()
    return [frames, grid.bits.at(-1)]
  }
  const size = 16 + 12 + 3 * 96 * 54 * 2, data = Buffer.alloc(size * 2)
  for (let i = 0; i < 2; ++i) {
    data.write('VLN1', i * size)
    data.writeUInt32LE(i, i * size + 4)
    data.writeBigInt64LE(BigInt(c.points[i]), i * size + 8)
    data.writeUInt16LE(16 * 45 * i, i * size + 28)
  }
  data[size + 27] = 4
  assert.deepEqual(decode(data), [[[0, 0, 0], [1, 45, 1]], 4])
  for (const off of [0, 4, 8, 16, 29, size, size + 4, size + 8, size + 27, size + 29]) {
    const corrupt = Buffer.from(data)
    corrupt[off] ^= 128
    assert.throws(() => decode(corrupt), e => ['TIME_UNVERIFIED', 'INTEGRITY_FAILED'].includes(e.code))
  }
  for (const bad of [data.subarray(0, -1), data.subarray(0, size), Buffer.concat([data, data])]) {
    assert.throws(() => decode(bad), { code: 'TIME_UNVERIFIED' })
  }
})

test('fallback only on capability exit before any result; no partial success, leaked diagnostics or dangling abort handler', async () => {
  const controller = new AbortController(), { signal } = controller
  const run = js => runLocal(process.execPath, ['-e', js], { maxBytes: 16, signal, stage: 'VIDEO', timeout: 5000 }, { cwd: root })
  assert.equal(await run('process.exitCode=72'), false)
  for (const code of ['process.exit(1)', 'process.stdout.write("data");process.exitCode=72', 'process.stderr.write("private-tokens");process.exitCode=72']) {
    await assert.rejects(run(code), e => e.code === 'INTEGRITY_FAILED' && !JSON.stringify(e).includes('private-tokens'))
  }
  const interrupted = run('setInterval(()=>{}, 1000)')
  controller.abort()
  await assert.rejects(interrupted, { code: 'CANCELED' })
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

for (const [depth, w] of [[8, 408], [10, 408], [8, 410], [10, 410], [8, 412]]) test(`portable/native equality: ${w}px ${depth}-bit lossless, repeated pictures, low bit, chroma, VFR and partial edge`,
  { skip: missing || !enabled ? 'requires optional Windows PyAV/NumPy/Numba and FFmpeg' : false }, async () => {
    const h = 218, unit = depth === 8 ? 1 : 2, format = unit === 1 ? 'yuv420p' : 'yuv420p10le'
    const y = w * h * unit, n = y * 3 / 2, raw = Buffer.alloc(n * 7)
    for (let i = 0; i < 7; ++i) {
      if (i >= 2 && i < 6) raw[n * i + y - unit] = 1
      if (i >= 3 && i < 5) raw[n * i + y] = 1
      if (i === 6) raw[n * (i + 1) - unit] = 1
    }
    const file = join(root, `tail-${w}.` + (unit === 1 ? 'mkv' : 'mp4'))
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', format, '-s', `${w}x${h}`, '-r', '25', '-i', 'pipe:0',
      '-vf', 'setpts=PTS+gte(N\\,3)*3+2', '-fps_mode', 'passthrough', '-c:v', 'libx264', '-threads', '1', '-qp', '0', '-pix_fmt', '+' + format, file],
    { windowsHide: true, timeout: 20000, input: raw })
    const meta = await inspectMedia(file, { kind: 'video', ffprobe: 'ffprobe' })
    assert.equal(meta.pixelFormat, format)
    assert.equal(meta.videoClock.count, 7)
    const read = async native => {
      const frames = []
      const { bits, backend } = await scanRaster(file, meta, { native, ff: 'ffmpeg', onFrame({ index, gray, uv, delta, colorDelta, colorBackDelta, changed }) {
        frames.push([changed, index, sha(gray), sha(uv), delta, colorDelta, colorBackDelta])
      } })
      assert.equal(backend, native ? 'avframe' : undefined)
      return { frames, bits }
    }
    const original = await read()
    assert.deepEqual(original.frames.map(f => f[0]), [0, 0, 1, 1, 0, 1, 1])
    assert.equal(original.bits.at(-1), 4)
    assert.deepEqual(await read(python), original)
    const points = Array.from({ length: 7 }, (_, i) => i)
    await assert.rejects(scanRaster(file, { ...meta, videoClock: { ...meta.videoClock, points } }, { native: python, ff: 'ffmpeg' }),
      { code: 'TIME_UNVERIFIED' })
    await assert.rejects(scanRaster(file, meta, { native: python, maxBytes: 1, ff: 'ffmpeg' }), { code: 'READ_LIMIT' })
  })

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { getEventListeners } from 'node:events'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { cleanup, root, sha } from './observe-harness.mjs'

after(cleanup)
Object.assign(process.env, { DSH_PROFILE: 'raster-test', DSH_PROFILE_DIR: join(root, 'profile') })
const { nativeKernel, nativePlan, nativeRoom } = await import('../lib/observe/native.mjs')
const { scanRaster } = await import('../lib/observe/raster.mjs')
const { inspectMedia } = await import('../lib/observe/visual.mjs')
const GiB = 1024 ** 3
const stub = { demuxer: 'mov', videoCodec: 'h264', sourceWidth: 1920, sourceHeight: 1080, pixelFormat: 'yuv420p',
  videoClock: { count: 360 } }
const native = await nativePlan(stub, 3110400)
const options = { cwd: root, windowsHide: true, timeout: 20000 }
const enabled = native && spawnSync(native.python, ['-I', '-B', '-c',
  'import sys, av, numpy; assert sys.version_info >= (3, 11) and av.library_versions["libavcodec"][0] == 63'], options).status === 0
const ff = 'ffmpeg', ffprobe = 'ffprobe'
const tools = enabled && [ff, ffprobe].every(cmd => spawnSync(cmd, ['-version'], options).status === 0)
const skip = 'requires optional local Windows PyAV (libavcodec 63) and NumPy'

test('bound both duration-independent raw volume and per-frame work; leave sustained scans on their original path', async () => {
  const mode = (bytes, count, diff = {}) => nativeKernel({ ...stub, ...diff, videoClock: { count } }, bytes)
  assert.equal(mode(GiB / 1024 - 1, 1024), undefined)
  assert.equal(mode(GiB / 1024, 1024), 'vector')
  assert.equal(mode(4 * GiB / 1024, 1024), 'vector')
  assert.equal(mode(4 * GiB / 1024 + 1, 1024), 'jit')
  assert.equal(mode(3110400, 1200), 'vector')
  assert.equal(mode(3110400, 1201), 'jit')
  assert.equal(mode(1382400, 1201), undefined)
  assert.equal(mode(1382400, 240), undefined)
  assert.equal(mode(3110400, 2160), 'jit')
  for (const diff of [{ sourceWidth: 1902 }, { sourceHeight: 1079 }, { videoCodec: 'hevc' }, { demuxer: 'matroska' }, { pixelFormat: 'yuv420p10le' }]) {
    assert.equal(mode(3110400, 360, diff), undefined)
  }
  assert.equal(mode(3110400, 1080, { sourceWidth: 1902 }), 'jit')
  assert.equal(mode(24883200, 144, { pixelFormat: 'yuv420p10le' }), 'vector')
  assert(nativeRoom(3110400, 6) >= 224 * 1024 ** 2 + 15 * 3110400)
  if (native) assert.equal(native.kernel, 'vector')
  for (const diff of [{ sourceWidth: 1901 }, { sourceWidth: 4100 }, { pixelFormat: 'yuv422p' }, { videoCodec: 'vp9' }]) {
    assert.equal(await nativePlan({ ...stub, ...diff }, 3110400), undefined)
  }
})

// H.264 decoders often clear padding. Exercise the exact production kernels
// on nonzero high bits and changing decoder row padding independently of AV.
test('vector scratch is bounded; no padding, stale pitch, alignment or partial-tile contamination', { skip: !enabled && skip }, () => {
  const helper = fileURLToPath(new URL('../lib/observe/native-scan.py', import.meta.url))
  execFileSync(native.python, ['-I', '-B', '-c', `
import sys, runpy, numpy as np
mod = runpy.run_path(sys.argv[1], init_globals={'np': np})
Vector, view = mod['Vector'], mod['view']
assert 'numba' not in sys.modules
class Plane(bytearray):
    pass
def plane(w, h, unit, pad, fill):
    pitch = w * unit + pad
    buf = Plane(bytes([fill]) * (pitch * h))
    buf.line_size, buf.width, buf.height, buf.buffer_size = pitch, w, h, len(buf)
    return buf
for width in [410, 412, 408, 416]:
    height, rows, cols = 219, 7, 13
    xs = ((2 * np.arange(384) + 1) * width) // 768
    ys = ((2 * np.arange(216) + 1) * height) // 432
    picks = [(xs, ys), (xs // 2, ys // 2), (xs // 2, ys // 2)]
    for unit, mask, dtype in [(1, 255, 'u1'), (2, 1023, '<u2')]:
        word = next(w for w in (8, 4, 2, 1) if (width // 2 * unit) % w == 0)
        wordmask = np.uint64(sum(mask << shift for shift in range(0, word * 8, unit * 8)))
        v = Vector(rows, cols, unit, word, picks)
        for k in range(3):
            w, h, step = (width // 2, (height + 1) // 2, 16) if k else (width, height, 32)
            x, y = picks[k]
            reference = (np.arange(w * h).reshape(h, w) & mask).astype(dtype)
            expected = reference[y[:, None], x[None, :]].reshape(54, 4, 96, 4).sum(axis=(1, 3))
            prev = None
            for pad, fill in [(8, 0), (24, 255)]:
                p = plane(w, h, unit, pad, fill)
                mutable = np.ndarray((h, w), dtype=dtype, buffer=p, strides=(p.line_size, unit))
                mutable[:] = reference
                if fill and unit == 2:
                    mutable |= 0xfc00
                data = view(p, w, h, unit)
                assert not data.flags.writeable and data.flags.aligned
                out = np.empty((54,96), '<u2')
                v.sample(p, data, k, out, mask)
                assert np.array_equal(out, expected)
                a = data.view(f'<u{word}')
                assert a.flags.aligned
                if prev is not None:
                    marks = np.zeros((rows, cols), 'u1')
                    v.mark(a, prev, marks, step, step * unit // word, wordmask)
                    assert not marks.any()
                    mutable[-1, -1] ^= 1
                    v.mark(a, prev, marks, step, step * unit // word, wordmask)
                    assert marks.sum() == 1 and marks[-1, -1]
                prev = a
bad = plane(410, 218, 2, 1, 0)
try:
    view(bad, 410, 218, 2)
except ValueError:
    pass
else:
    raise AssertionError('unaligned plane accepted')
assert sum(b.nbytes for b in Vector(128, 128, 2, 8, []).scratch.values()) == 40 * 1024 ** 2
`, helper], options)
})

for (const unit of [1, 2]) test(`vector and portable measurements agree through VFR, chroma and low bits (${unit === 1 ? 8 : 10} bit)`,
  { skip: !tools && skip + ' and FFmpeg' }, async () => {
    const w = 410, h = 218, y = w * h * unit, n = y * 3 / 2, raw = Buffer.alloc(n * 8)
    for (let i = 0; i < 8; i++) {
      if (i >= 2 && i < 6) raw[n * i + y - unit] = 1
      if (i >= 3 && i < 5) raw[n * i + y] = 1
      if (i >= 6) raw[n * (i + 1) - unit] = 1
    }
    const file = join(root, `vector-${unit}.` + (unit === 1 ? 'mkv' : 'mp4'))
    const fmt = unit === 1 ? 'yuv420p' : 'yuv420p10le'
    execFileSync(ff, ['-nostdin', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', fmt, '-s', `${w}x${h}`, '-r', '25', '-i', 'pipe:0',
      '-vf', 'setpts=PTS+gte(N\\,3)*3+2', '-fps_mode', 'passthrough', '-c:v', 'libx264', '-threads', '1', '-qp', '0', '-pix_fmt', '+' + fmt, file],
    { ...options, input: raw })
    const meta = await inspectMedia(file, { kind: 'video', ffprobe, verifyInRaster: true })
    assert(meta.videoClock.cadence[0] < meta.videoClock.cadence[1])
    const read = async plan => {
      const frames = []
      const { bits, backend } = await scanRaster(file, meta, { ff, native: plan, onFrame({ index, changed, gray, uv, delta, colorDelta, colorBackDelta }) {
        frames.push([index, changed, sha(gray), sha(uv), delta, colorDelta, colorBackDelta])
      } })
      assert.equal(backend, plan ? 'avframe' : undefined)
      assert.deepEqual(frames.map(f => f[1]), [0, 0, 1, 1, 0, 1, 1, 0])
      return { bits, frames }
    }
    assert.deepEqual(await read(native), await read())
    // Never retry with another decoder after the helper starts consuming data.
    const points = Array.from({ length: 8 }, (_, i) => i)
    await assert.rejects(scanRaster(file, { ...meta, videoClock: { ...meta.videoClock, points } }, { native }), { code: 'TIME_UNVERIFIED' })
    const controller = new AbortController(), { signal } = controller
    await assert.rejects(scanRaster(file, meta, { native, signal, onFrame: () => controller.abort() }), { code: 'CANCELED' })
    assert.equal(getEventListeners(signal, 'abort').length, 0)
    await assert.rejects(scanRaster(file, meta, { ff, native: { ...native, kernel: 'bad' } }), { code: 'UNSUPPORTED_MEDIA' })
  })

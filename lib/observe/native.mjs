import { lstat } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { basename, delimiter, dirname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail, pointAt, runLocal } from './clock.mjs'
import { thumbnail } from './planes.mjs'
import { rasterTime } from './resources.mjs'

const script = fileURLToPath(new URL('./native-scan.py', import.meta.url))
const MiB = 1024 ** 2, header = 16, sums = 96 * 54 * 3 * 2
const pop = new Uint8Array(256)
for (let i = 1; i < 256; ++i) pop[i] = pop[i >>> 1] + (i & 1)

// No bare command, current directory, Python launcher, Store alias, activated
// project or source-supplied interpreter. Only a standard local CPython install
// already on the host's PATH, or an explicit administrator override.
function local(path) {
  return typeof path === 'string' && /^[a-z]:[\\/]/i.test(path) && !path.slice(2).includes(':')
}

async function interpreter() {
  const { VLENS_RASTER_PYTHON: explicit, LOCALAPPDATA, ProgramFiles, PATH } = process.env
  let path = explicit
  if (explicit === undefined) {
    const roots = [local(LOCALAPPDATA) && join(LOCALAPPDATA, 'Programs', 'Python'), ProgramFiles]
      .filter(local).map(root => resolve(root).toLowerCase())
    const dir = PATH?.split(delimiter).filter(local).map(d => resolve(d)).find(d =>
      /^Python3\d{2}$/i.test(basename(d)) && roots.includes(dirname(d).toLowerCase()))
    if (dir) path = join(dir, 'python.exe')
  }
  if (!local(path) || !/^python\.exe$/i.test(basename(path)) || normalize(path) !== resolve(path)) return
  const stat = await lstat(path).catch(() => null)
  if (stat?.isFile() && stat.size > 0) return path
}

function supported(meta) {
  return ['mov', 'matroska'].includes(meta.demuxer) && ['h264', 'hevc'].includes(meta.videoCodec) &&
    ['yuv420p', 'yuv420p10le'].includes(meta.pixelFormat) && meta.sourceWidth % 2 === 0 &&
    meta.sourceWidth >= 384 && meta.sourceHeight >= 216 && Math.max(meta.sourceWidth, meta.sourceHeight) <= 4096
}

// Raw output has less startup cost on small clips; compiling the parallel
// kernels pays off on sustained scans. Decide before opening the file, not
// from an initial sample of pictures or from the compressed file size.
export function nativeKernel(meta, bytes) {
  const { videoClock: { count }, sourceWidth, sourceHeight, demuxer, videoCodec, pixelFormat } = meta
  const total = bytes * count, GiB = 1024 * MiB
  const sustained = total >= 3 * GiB
  // Narrow chroma words were slower. Only expand beyond the old 3 GiB
  // admission for the measured 8-bit H.264 / MOV workload.
  const aligned = sourceWidth % 16 === 0 && sourceHeight % 2 === 0
  const common = demuxer === 'mov' && videoCodec === 'h264' && pixelFormat === 'yuv420p'
  if (aligned && (sustained || common) && total >= GiB && total <= 4 * GiB && count <= 1200) return 'vector'
  if (sustained) return 'jit'
}

export async function nativePlan(meta, bytes) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !supported(meta) || availableParallelism() < 8) return
  const kernel = nativeKernel(meta, bytes)
  if (!kernel) return
  const python = await interpreter()
  if (!python) return
  const threads = availableParallelism() >= 16 ? 6 : 4
  return { python, threads, lanes: availableParallelism() >= 12 ? 4 : 2, kernel }
}

// Conservative working allowance for the JIT (or bounded vector scratch in
// lieu of the JIT), references and decode threads. No reduction for short clips.
// The same store arbitrates concurrent producers before we start a worker.
export const nativeRoom = (bytes, threads) => 224 * MiB + bytes * (2 * threads + 3)

export function packets(layout, clock, result, onFrame) {
  const { stride, bits, rows, cols } = result
  const size = header + stride + sums, record = Buffer.allocUnsafe(size)
  const view = new DataView(record.buffer, record.byteOffset + header + stride, sums)
  const measure = thumbnail(layout, true), lastBits = cols * rows % 8 || 8
  let offset = 0, index = 0
  function accept() {
    if (index >= clock.count || record.readUInt32LE(0) !== 0x314e4c56 || record.readUInt32LE(4) !== index) fail('TIME_UNVERIFIED')
    const ts = record.readBigInt64LE(8), expected = pointAt(clock, index)
    if (ts !== BigInt(expected)) fail('TIME_UNVERIFIED', { stage: 'VIDEO', reason: 'VIDEO_PTS', frame: index, pts: Number(ts), expected })
    const mask = record.subarray(header, header + stride)
    if (mask[stride - 1] >>> lastBits) fail()
    let changed = 0
    for (let i = 0; i < stride; ++i) changed += pop[mask[i]]
    if (index) bits.set(mask, (index - 1) * stride)
    else if (changed) fail()
    onFrame({ ...measure(view, index), changed })
    ++index
  }
  function onData(chunk) {
    for (let pos = 0; pos < chunk.length;) {
      const n = Math.min(size - offset, chunk.length - pos)
      chunk.copy(record, offset, pos, pos + n)
      pos += n
      offset += n
      if (offset === size) { accept(); offset = 0 }
    }
  }
  function finish() {
    if (offset || index !== clock.count) fail('TIME_UNVERIFIED', { stage: 'VIDEO', reason: 'FRAME_COUNT', actual: index, expected: clock.count })
  }
  return { onData, finish, maxBytes: size * clock.count }
}

export async function nativeScan(file, meta, layout, result, onFrame, signal, { python, threads, lanes = 4, kernel = 'jit' }) {
  const { videoClock: c, demuxer, videoCodec, pixelFormat } = meta
  if (!supported(meta) || !local(python) || ![4, 6].includes(threads) || ![2, 4].includes(lanes) ||
      !['vector', 'jit'].includes(kernel)) fail('UNSUPPORTED_MEDIA')
  const { onData, finish, maxBytes } = packets(layout, c, result, onFrame)
  const { SystemRoot, TEMP, TMP } = process.env
  const args = ['-I', '-B', '-X', 'utf8', script, kernel, file, demuxer, videoCodec, pixelFormat,
    ...[layout.width, layout.height, c.stream, c.num, c.den, c.count, threads].map(String)]
  const status = await runLocal(python, args, { signal, onData, maxBytes, stage: 'VIDEO', timeout: rasterTime(c.count, layout.bytes) }, {
    cwd: dirname(script), env: { SystemRoot, TEMP, TMP, OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', NUMBA_NUM_THREADS: String(lanes) },
  })
  if (status === false) return false // preflight ended before opening the file
  finish()
  result.backend = 'avframe'
  return true
}

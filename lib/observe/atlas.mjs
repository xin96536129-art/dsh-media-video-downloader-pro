// One private atlas per immutable edition. Only the worker sees the pixel
// stream. A failed scan never publishes a partly populated, searchable map.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { diagnostic, fail, MediaError, pointAt, seconds } from './clock.mjs'
import { safeCode } from './store.mjs'
import { replayRegion } from './replay.mjs'
import { rasterLayout } from './planes.mjs'
import { nativePlan, nativeRoom } from './native.mjs'
import { createEpisodeIndex, episodeBytes, episodeScratch } from './episodes.mjs'
import { createSketch, sketchBytes, sketchScratch } from './sketch.mjs'

const MiB = 1024 * 1024
const taskName = 'video-lens/atlas-v1'
const branch = 16

// No temporal averaging: every bit in a child survives in its ancestors.
// Compared with a binary tree the 16-way tree adds about 1/15 of leaf space.
export function hierarchy({ bits, stride, frames }) {
  const levels = []
  let children = frames - 1, input = bits
  while (children > branch) {
    const parents = Math.ceil(children / branch)
    const output = new Uint8Array(parents * stride)
    for (let i = 0; i < children; i++) {
      const to = Math.floor(i / branch) * stride, from = i * stride
      for (let j = 0; j < stride; j++) output[to + j] |= input[from + j]
    }
    levels.push(output)
    children = parents
    input = output
  }
  return levels
}

// Only transfer owned storage. Worker memory and half-filled arrays must not
// survive cancellation; the caller retains the file lease until worker exit.
function buffers(data, found = new Set()) {
  if (ArrayBuffer.isView(data)) found.add(data.buffer)
  else if (data && typeof data === 'object') for (const child of Object.values(data)) buffers(child, found)
  return found
}

function visualBound({ sourceWidth, sourceHeight, videoClock }) {
  if (!videoClock) return 0
  const stride = Math.ceil(Math.ceil(sourceWidth / 32) * Math.ceil(sourceHeight / 32) / 8)
  const { count } = videoClock
  return Math.ceil((count - 1) * stride * 1.07 + 78 * count + stride * 6 + 8192 + episodeBytes + sketchBytes)
}

function audioBound(item) {
  if (item.audioState === 'absent') return 0
  const { sampleRate, channels, audioClock: c } = (item.audio ?? item.main).meta
  const tick = c.num * sampleRate / c.den
  const cap = Math.ceil((c.end - c.first) * tick) + Math.ceil(2 * tick) + 2
  const blocks = Math.ceil(cap / Math.max(1, Math.round(sampleRate / 50)))
  return Math.min(32 * MiB, 1536 + blocks * (6 + channels * 2) * 8)
}

async function scan({ item, ff, budget, region, native }, signal) {
  const { meta, file } = item.main
  if (region) {
    const { scanRegion } = await import('./raster.mjs')
    const out = await scanRegion(file, meta, { ff, signal, ...region })
    const bits = region.peaks ? out.bits : out
    if (!(bits instanceof Uint8Array) || bits.length !== Math.ceil((region.to - region.from) / 8) ||
      region.peaks && (!(out.topSix instanceof Float64Array) || out.topSix.length !== 12)) fail('ANALYSIS_FAILED')
    return { out, storage: [...buffers(out)] }
  }
  const out = {}
  let remaining = budget
  if (item.kind === 'video') {
    const { scanRaster } = await import('./raster.mjs')
    const { createMovement, movementAt } = await import('./movement.mjs')
    const { sourceWidth: width, sourceHeight: height, videoClock: { count } } = meta
    const stride = Math.ceil(Math.ceil(width / 32) * Math.ceil(height / 32) / 8)
    const bytes = (count - 1) * stride
    if (visualBound(meta) > budget) fail('INDEX_LIMIT')
    const clock = meta.videoClock
    const episodes = createEpisodeIndex(clock), sketch = createSketch(clock)
    const motion = createMovement({ count, width, height, timeAt: i => seconds(clock, pointAt(clock, i)),
      onCells(i, previous, gray, errors, oldUV, uv, colors) {
        episodes.onCells(i, previous, gray, errors, oldUV, uv, colors)
        sketch.push(i, gray, i ? errors : undefined)
      } })
    let seen = 0, changedPairs = 0
    const raster = await scanRaster(file, meta, { ff, signal, native, maxBytes: Math.max(1, bytes), onFrame(frame) {
      if (frame.index !== seen++ || seen > count) fail('TIME_UNVERIFIED')
      if (frame.changed) changedPairs++
      motion.push(frame)
    } })
    if (seen !== count || raster.frames !== count || raster.bits.byteLength !== bytes || raster.stride !== stride) fail('TIME_UNVERIFIED')
    out.raster = { ...raster, levels: hierarchy(raster) }
    out.motion = motion.finish()
    const kinds = { still: 0, change: 0, motion: 0, cut: 0, gradual: 0, flash: 0 }
    let cutCandidates = 0, reframes = 0, segments = 1
    const boundaries = new Uint32Array(count)
    // Avoid grouping every transition into a single cut. Counts describe
    // measured frame pairs, not the number of shots or events in the work.
    for (let i = 1; i < count; i++) {
      const e = movementAt(out.motion, i)
      if (!Object.hasOwn(kinds, e.kind)) fail('ANALYSIS_FAILED')
      episodes.edge(i, e)
      kinds[e.kind]++
      if (e.kind === 'cut' || e.cutCandidate) {
        boundaries[segments++] = i
        cutCandidates++
      } else if (e.reframe) {
        boundaries[segments++] = i
        reframes++
      } else if (e.kind === 'gradual' && e.startIndex === i) {
        // Keep the overlap itself navigable instead of inventing a hard
        // boundary at its midpoint. The final changed frame starts the tail.
        boundaries[segments++] = i
        if (e.endIndex > i) boundaries[segments++] = e.endIndex
      }
    }
    if (count - 1 - kinds.still !== changedPairs) fail('ANALYSIS_FAILED')
    const phases = episodes.finish()
    if (phases) out.episodes = phases
    out.sketch = sketch.finish()
    if (!(out.sketch instanceof Uint8Array) || out.sketch.buffer.byteLength > sketchBytes) fail('ANALYSIS_FAILED')
    out.boundaries = boundaries.slice(0, segments)
    out.video = { decoded: seen, ptsChecked: seen, pairs: count - 1, changedPairs, kinds, cutCandidates, reframes, segments,
      tile: raster.tile, grid: [raster.cols, raster.rows], format: raster.format, gridAxes: 'source',
      backend: raster.backend ?? 'rawvideo', motionGrid: [96, 54], indexLevels: out.raster.levels.length + 1 }
    for (const b of buffers(out)) remaining -= b.byteLength
    remaining -= 8192 // reserved for navigation after the full sound pass
  }
  if (item.audioState !== 'absent') {
    const { scanWave } = await import('./wave.mjs')
    if (remaining <= 0) fail('INDEX_LIMIT')
    try { out.wave = await scanWave(item, { ff, signal, maxBytes: Math.min(32 * MiB, remaining) }) }
    catch (error) { throw new MediaError(safeCode(error, 'ANALYSIS_FAILED'), error?.diagnostic, 'AUDIO') }
  }
  signal.throwIfAborted()
  if (out.video) {
    const { buildLandmarks } = await import('./landmarks.mjs')
    const points = buildLandmarks(out, meta.videoClock, item.audioOffset)
    if (points != null) {
      if (!(points instanceof Uint32Array) || points.buffer.byteLength > 8192) fail('INDEX_LIMIT')
      out.landmarks = points
    }
  }
  const storage = [...buffers(out)]
  out.indexBytes = storage.reduce((n, b) => n + b.byteLength, 0)
  if (out.indexBytes > budget) fail('INDEX_LIMIT')
  return { out, storage }
}

if (!isMainThread && workerData?.task === taskName) {
  const stop = new AbortController()
  parentPort.once('message', () => stop.abort())
  try {
    const { out, storage } = await scan(workerData, stop.signal)
    // All shared results are plain typed arrays with owned ArrayBuffers.
    parentPort.postMessage({ out }, storage)
  } catch (error) {
    parentPort.postMessage({ code: safeCode(error, 'ANALYSIS_FAILED'), diagnostic: diagnostic(error?.diagnostic, 'VIDEO') })
  } finally { parentPort.close() }
}

function workerInitDiagnostic(error) {
  return { stage: 'VIDEO', reason: error?.code === 'ENOMEM' ? 'WORKER_MEMORY' : 'WORKER_INIT' }
}

export async function workerScan(item, ff, budget, signal, region, native, createWorker = null) {
  signal.throwIfAborted()
  const { PATH, SystemRoot, TEMP, TMP } = process.env
  let worker
  try {
    const options = {
      workerData: { task: taskName, item, ff, budget, region, native }, env: { PATH, SystemRoot, TEMP, TMP }, execArgv: [],
    }
    worker = createWorker ? createWorker(options) : new Worker(new URL('./atlas.mjs', import.meta.url), options)
  } catch (error) {
    // Startup failures (for example ERR_WORKER_INIT_FAILED or ENOMEM) are
    // local analysis failures. Never forward the system message or code.
    throw new MediaError(safeCode(error, 'ANALYSIS_FAILED'), workerInitDiagnostic(error))
  }
  return new Promise((resolve, reject) => {
    const cancel = () => worker.postMessage('cancel')
    signal.addEventListener('abort', cancel, { once: true })
    let result, crashed = false, workerError
    worker.once('message', data => { result = data })
    worker.once('error', error => { crashed = true; workerError = error })
    worker.once('exit', code => {
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) return reject(signal.reason)
      if (crashed) return reject(new MediaError('ANALYSIS_FAILED', workerInitDiagnostic(workerError)))
      if (!crashed && !code && result?.out) return resolve(result.out)
      reject(new MediaError(safeCode(result, 'ANALYSIS_FAILED'), result?.diagnostic))
    })
  })
}

// The object is restored from the cold index on every page. Recheck the full
// original even when this edition already has an exact mask for the window.
export async function refineRegion(item, region, { signal, ff, verify }) {
  await verify(item.main)
  signal.throwIfAborted()
  return replayRegion(item, region, ff, async () => {
    const result = await workerScan({ main: item.main }, ff, 0, signal, region)
    signal.throwIfAborted()
    return result
  })
}

// Preserve original order and text separately. Two sorted event lists give
// exact overlap counts for any half-open time range, including overlapping
// subtitles. A chapter with no end remains a point, never an inferred interval.
function cueIndex(rows) {
  const starts = [], ends = [], markers = []
  for (const { start, end } of rows) {
    if (end == null) markers.push(start)
    else { starts.push(start); ends.push(end) }
  }
  return { starts: Float64Array.from(starts).sort(), ends: Float64Array.from(ends).sort(), markers: Float64Array.from(markers).sort() }
}

export async function analyzeEdition(items, text, { ff, signal, holdIndex }) {
  const byItem = new Map()
  for (const row of text.rows) if (row.start != null) {
    if (!byItem.has(row.item)) byItem.set(row.item, [])
    byItem.get(row.item).push(row)
  }
  for (const item of items) {
    signal.throwIfAborted()
    if (item.kind === 'image') continue
    const timed = byItem.get(item.item) ?? []
    const cues = cueIndex(timed)
    const textBytes = cues.starts.byteLength + cues.ends.byteLength + cues.markers.byteLength
    // Do not pass title, URLs, account metadata, text or service handles.
    const { kind, main, audio, audioOffset, audioState } = item
    const capacity = visualBound(main.meta) + audioBound(item)
    if (!Number.isSafeInteger(capacity) || capacity <= 0) fail('INDEX_LIMIT')
    // Two source frames and clock clone room on top of the producer allowance.
    const frameBytes = kind === 'video' ? rasterLayout(main.meta).bytes : 0
    const reserve = capacity + textBytes
    const clockBytes = (main.meta.videoClock?.count ?? 0) * 16 + (frameBytes ? episodeScratch + sketchScratch : 0)
    let native = frameBytes ? await nativePlan(main.meta, frameBytes) : undefined, commit
    while (native) {
      try { commit = holdIndex(reserve, clockBytes + nativeRoom(frameBytes, native.threads)); break }
      catch (error) {
        if (error?.code !== 'INDEX_LIMIT') throw error
        native = native.threads === 6 ? { ...native, threads: 4 } : undefined
      }
    }
    commit ??= holdIndex(reserve, clockBytes + 2 * frameBytes)
    const result = await workerScan({ kind, main, audio, audioOffset, audioState }, ff, capacity, signal, undefined, native)
      .catch(error => { if (error instanceof MediaError) error.item = item.item; throw error })
    const indexBytes = result.indexBytes + textBytes
    commit(Math.max(1, indexBytes))
    item.analysis = { ...result, cues, indexBytes, timedRows: timed.length }
  }
}

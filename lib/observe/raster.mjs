import { fail, localObject, MediaError, pointAt, runMedia, sourceArgs } from './clock.mjs'
import { markChanges, rasterLayout, regionComparator, thumbnail, TILE } from './planes.mjs'
import { rasterTime } from './resources.mjs'

// This is a private, fixed-format metadata pipe at loglevel=error, NOT a
// diagnostic log. A decoder error or any other stray bytes invalidate the scan.
function reports(clock, stop) {
  let tail = '', index = 0, marker = false
  function onReport(chunk) {
    const lines = (tail + chunk.toString('latin1')).split(/\r?\n/)
    tail = lines.pop()
    if (tail.length > 128) fail()
    for (const line of lines) {
      if (marker) {
        if (line !== 'vlens=1') fail()
        ++index
      } else {
        if (line.length > 128) fail()
        const record = /^frame:(\d+) +pts:(-?\d+) +pts_time:-?\d+(?:\.\d+)?(?:e[+-]?\d+)? *$/.exec(line)
        if (!record) fail()
        const pts = Number(record[2])
        if (index >= stop || +record[1] !== index || !Number.isSafeInteger(pts) || pts !== pointAt(clock, index)) {
          fail('TIME_UNVERIFIED', { reason: 'VIDEO_PTS', frame: index, pts, expected: index < stop ? pointAt(clock, index) : undefined })
        }
      }
      marker = !marker
    }
  }
  function finish() {
    if (tail || marker || index !== stop) fail('TIME_UNVERIFIED', { stage: 'VIDEO', reason: 'FRAME_COUNT', actual: index, expected: stop })
  }
  return { onReport, finish }
}

function decoder(file, meta, first, stop, window) {
  const { num, den, stream } = meta.videoClock, tb = `${num}/${den}`
  // Metadata-only assertions. A negative SAR or zero time base is a hard
  // filter error, even after reconfiguration to a raster of equal byte size.
  // SAR is irrelevant to raw coded coordinates; preserve the native PTS unit.
  const dimensions = `eq(w,${meta.sourceWidth})*eq(h,${meta.sourceHeight})`
  const filters = [`setsar='if(${dimensions},1,-1)'`, `settb='if(eq(intb,${tb}),intb,0)'`]
  // A region pass still checks every decoded PTS from zero through stop-1.
  // Drop the unneeded prefix only AFTER verification, before the raw pipe.
  if (stop < meta.videoClock.count) filters.push(`trim=end_frame=${stop}`)
  filters.push('metadata=mode=delete', 'metadata=mode=add:key=vlens:value=1',
    "metadata=mode=print:key=vlens:file='pipe\\:2':direct=1")
  if (first) filters.push(`trim=start_frame=${first}`)
  // A native, tile-aligned crop keeps the exact phase of all supported
  // 4:2:0 / 4:1:0 / packed samples. No resampling or pixel format change.
  if (window) filters.push(`crop=${window.join(':')}:exact=1`)
  // '+' forbids FFmpeg's implicit pixel-format conversions. Do not rotate,
  // rescale, seek, deduplicate, or synthesize timestamps.
  return ['-nostdin', '-xerror', '-copyts', '-noautorotate', ...sourceArgs(file, meta),
    '-map', `0:${stream}`, '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    '-filter_threads', '1', '-noautoscale', '-vf', filters.join(','), '-fps_mode', 'passthrough',
    '-enc_time_base', tb, '-c:v', 'rawvideo', '-threads', '1', '-pix_fmt', '+' + meta.pixelFormat, '-f', 'rawvideo', 'pipe:1']
}

// The two pipes are independently scheduled. Commit results only after both
// have been exhausted and verified, and the decoder has closed successfully.
async function decode(file, meta, { ff, signal }, prepare) {
  try {
    if (signal?.aborted) fail('CANCELED')
    if (meta?.kind !== 'video' || !meta.videoClock || !['mov', 'matroska'].includes(meta.demuxer)) fail('UNSUPPORTED_MEDIA')
    const clock = meta.videoClock, { count, stream, num, den } = clock
    if (![count, stream, num, den].every(Number.isSafeInteger) || stream < 0 || stream !== meta.stream ||
        count < 1 || num < 1 || den < 1) fail('TIME_UNVERIFIED')
    if (count > 2_000_000) fail('READ_LIMIT', { stage: 'VIDEO', reason: 'FRAME_COUNT', actual: count, limit: 2_000_000 })
    const source = rasterLayout(meta)
    await localObject(file, 'video', meta)
    if (signal?.aborted) fail('CANCELED')
    const { first = 0, stop = count, frameReady, result, layout = source, window, direct } = prepare(source, count)
    if (direct && await direct()) {
      await localObject(file, 'video', meta)
      if (signal?.aborted) fail('CANCELED')
      return result
    }
    const report = reports(clock, stop)
    const frames = Array.from({ length: Math.min(2, stop - first) }, () => {
      const data = Buffer.allocUnsafe(layout.bytes)
      return { data, view: new DataView(data.buffer, data.byteOffset, data.length) }
    })
    let offset = 0, index = first
    function onData(chunk) {
      let pos = 0
      while (pos < chunk.length) {
        if (signal?.aborted) fail('CANCELED')
        const slot = (index - first) & 1, frame = frames[slot]
        const length = Math.min(chunk.length - pos, layout.bytes - offset)
        chunk.copy(frame.data, offset, pos, pos + length)
        offset += length
        pos += length
        if (offset !== layout.bytes) continue
        frameReady(index, frame, index === first ? undefined : frames[slot ^ 1])
        ++index
        offset = 0
      }
    }
    const rawBytes = (stop - first) * layout.bytes
    const timeout = rasterTime(stop, source.bytes)
    await runMedia(ff, decoder(file, meta, first, stop, window), { signal, maxBytes: rawBytes, onData, onReport: report.onReport, timeout, stage: 'VIDEO' })
    report.finish()
    if (offset || index !== stop) fail('TIME_UNVERIFIED', { stage: 'VIDEO', reason: 'FRAME_BYTES', expected: rawBytes, actual: (index - first) * layout.bytes + offset })
    await localObject(file, 'video', meta)
    if (signal?.aborted) fail('CANCELED')
    return result
  } catch (error) {
    if (error instanceof MediaError) throw error
    fail()
  }
}

// The borrowed gray and UV views are valid for the synchronous callback only.
export async function scanRaster(file, meta, { ff, signal, native, onFrame = () => {}, maxBytes = 64 * 1024 * 1024 } = {}) {
  return decode(file, meta, { ff, signal }, (layout, count) => {
    const cols = Math.ceil(layout.width / TILE), rows = Math.ceil(layout.height / TILE)
    const stride = Math.ceil(cols * rows / 8), size = (count - 1) * stride
    if (!Number.isSafeInteger(maxBytes) || size > maxBytes) fail('READ_LIMIT', { stage: 'VIDEO', reason: 'INDEX_BYTES', actual: size, limit: maxBytes })
    const result = { bits: new Uint8Array(size), cols, rows, tile: TILE, stride, frames: count, format: meta.pixelFormat }
    let measure
    async function direct() {
      const { nativeScan } = await import('./native.mjs')
      return nativeScan(file, meta, layout, result, onFrame, signal, native)
    }
    function frameReady(index, current, previous) {
      measure ??= thumbnail(layout)
      const changed = !previous || current.data.equals(previous.data) ? 0
        : markChanges(layout.planes, previous.view, current.view, result, index)
      onFrame({ ...measure(current.view, index), changed })
    }
    return { result, frameReady, direct: native && direct }
  })
}

// Pair i is (i-1, i). No thumbnail, tile bitset, or motion work on this pass.
export async function scanRegion(file, meta, { ff, signal, sourceBox, from, to, peaks = false } = {}) {
  return decode(file, meta, { ff, signal }, (source, count) => {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to <= from || to > count) fail('INVALID_VIEW')
    regionComparator(source, sourceBox) // validate against the full coded geometry first
    const [x, y, w, h] = sourceBox
    // FFmpeg's crop filter cannot accept packed 4:2:2 without converting
    // format. Keep the full native pipe for that layout instead.
    const packedPair = source.planes[0].shared !== undefined
    const left = packedPair ? 0 : TILE * Math.floor(x / TILE), top = packedPair ? 0 : TILE * Math.floor(y / TILE)
    const width = packedPair ? source.width : Math.min(source.width, TILE * Math.ceil((x + w) / TILE)) - left
    const height = packedPair ? source.height : Math.min(source.height, TILE * Math.ceil((y + h) / TILE)) - top
    const layout = rasterLayout({ ...meta, sourceWidth: width, sourceHeight: height })
    const compare = regionComparator(layout, [x - left, y - top, w, h], peaks)
    // Preserve the previous worst-case bound of 128M RGBA pixel pairs.
    if (peaks && compare.visits * (to - from) > 512_000_000) fail('READ_LIMIT')
    const bits = new Uint8Array(Math.ceil((to - from) / 8))
    const topSix = peaks && new Float64Array(12) // (rms, index), earlier wins ties
    const result = peaks ? { bits, topSix } : bits
    function frameReady(index, current, previous) {
      if (!previous) return
      const score = compare(previous.view, current.view)
      if (!score) return
      const bit = index - from
      bits[bit >> 3] |= 1 << (bit & 7)
      if (!peaks || score <= topSix[10]) return
      let i = 10
      while (i && score > topSix[i - 2]) i -= 2
      topSix.copyWithin(i + 2, i)
      topSix[i] = score
      topSix[i + 1] = index
    }
    return { first: from - 1, stop: to, result, frameReady, layout, window: packedPair ? undefined : [width, height, left, top] }
  })
}

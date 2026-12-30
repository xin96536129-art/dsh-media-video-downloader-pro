import { spawn } from 'node:child_process'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { ioTime } from './resources.mjs'
import { aacEdit } from './aac-edit.mjs'

const MiB = 1024 * 1024
const integer = Number.isSafeInteger
const stillFormats = ['jpeg_pipe', 'png_pipe', 'webp_pipe']
export const MAX_PIXELS = 36_000_000

// Only these local measurements may cross the worker or appear in durable
// job detail. Never copy an exception, decoder output, a URL or source tags.
const stages = new Set(['OBJECT', 'STREAMS', 'PACKETS', 'TRACK_HEAD', 'TRACK_TAIL', 'LAYOUT', 'VIDEO', 'AUDIO', 'FRAME'])
const reasons = new Set(['TIMEOUT_MS', 'OUTPUT_BYTES', 'PIXELS', 'DIMENSION', 'PACKET_COUNT', 'IMAGE_CHUNKS',
  'FRAME_BYTES', 'OBJECT_BYTES', 'FRAME_COUNT', 'INDEX_BYTES', 'VIDEO_PTS', 'AUDIO_PTS', 'AUDIO_TAIL', 'AUDIO_COUNT',
  'WORKER_INIT', 'WORKER_MEMORY'])
export function diagnostic(info, stage) {
  if (!info && !stage) return
  const data = {}
  const origin = info?.stage, reason = info?.reason
  if (stages.has(origin)) data.stage = origin
  else if (stages.has(stage)) data.stage = stage
  if (reasons.has(reason)) {
    data.reason = reason
    for (const key of ['frame', 'pts', 'expected', 'actual', 'limit', 'bytes']) {
      const value = info[key]
      if (integer(value)) data[key] = value
    }
  }
  return Object.keys(data).length ? data : undefined
}

export class MediaError extends Error {
  constructor(code, info, stage) {
    super('Media operation failed')
    this.code = code
    this.diagnostic = diagnostic(info, stage)
  }
}

export function fail(code = 'INTEGRITY_FAILED', info) {
  throw new MediaError(code, info)
}

// Never log, forward or retain the tool's diagnostics (paths, tags, etc.). Wait for
// close, including on abort, before the owner can release its file lease.
export function runMedia(exe, args, options) {
  return runLocal(exe, ['-hide_banner', '-v', 'error', '-max_alloc', String(192 * MiB), ...args], options)
}

export function runLocal(exe, args, { signal, maxBytes, onData, onReport, input, timeout = 30_000, stage }, helper) {
  if (signal?.aborted) fail('CANCELED')
  if (!exe) fail('MEDIA_TOOL_UNAVAILABLE')
  return new Promise((resolve, reject) => {
    const { PATH, SystemRoot, TEMP, TMP } = process.env
    const child = spawn(exe, args, {
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true, cwd: helper?.cwd,
      env: helper?.env ?? { PATH, SystemRoot, TEMP, TMP },
    })
    let error, length = 0
    const chunks = []
    function stop(code, info) {
      error ??= new MediaError(code, info, stage)
      child.kill('SIGKILL')
    }
    const rejectChunk = err => err instanceof MediaError ? stop(err.code, err.diagnostic) : stop('INTEGRITY_FAILED')
    const abort = () => stop('CANCELED')
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => stop('READ_LIMIT', { reason: 'TIMEOUT_MS', limit: timeout, bytes: length }), timeout)
    child.on('error', () => { error ??= new MediaError('MEDIA_TOOL_UNAVAILABLE', null, stage) })
    child.stdout.on('error', () => stop('INTEGRITY_FAILED'))
    child.stderr.on('error', () => stop('INTEGRITY_FAILED'))
    // Only a decoder with a strict, bounded metadata parser may use fd 2
    // for per-frame records. Every other byte is an error, never a log.
    child.stderr.on('data', chunk => {
      if (error) return
      if (!onReport) return stop('INTEGRITY_FAILED')
      try { onReport(chunk) } catch (err) { rejectChunk(err) }
    })
    child.stdout.on('data', chunk => {
      if (error) return
      length += chunk.length
      if (length > maxBytes) return stage === 'VIDEO'
        ? stop('TIME_UNVERIFIED', { reason: 'FRAME_BYTES', actual: length, expected: maxBytes })
        : stop('READ_LIMIT', { reason: 'OUTPUT_BYTES', actual: length, limit: maxBytes })
      if (!onData) chunks.push(chunk)
      else {
        try { onData(chunk) } catch (err) { rejectChunk(err) }
      }
    })
    if (input) {
      child.stdin.on('error', () => stop('INTEGRITY_FAILED'))
      child.stdin.end(input)
    }
    child.once('close', status => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (helper && !error && !length && status === 72) return resolve(false)
      if (error || status !== 0) return reject(error ?? new MediaError('INTEGRITY_FAILED', null, stage))
      resolve(onData ? undefined : Buffer.concat(chunks, length))
    })
  })
}

function checkImage(bytes, demuxer) {
  if (demuxer === 'jpeg_pipe') {
    if (bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) fail()
    return
  }
  const png = demuxer === 'png_pipe'
  if (!png && bytes.readUInt32LE(4) + 8 !== bytes.length) fail()
  let i = png ? 8 : 12, type, chunks = 0
  while (i + 8 <= bytes.length) {
    if (++chunks > 100_000) fail('READ_LIMIT', { stage: 'OBJECT', reason: 'IMAGE_CHUNKS', actual: chunks, limit: 100_000 })
    type = bytes.toString('latin1', png ? i + 4 : i, png ? i + 8 : i + 4)
    if (['acTL', 'fcTL', 'fdAT', 'ANIM', 'ANMF'].includes(type) || (type === 'VP8X' && bytes[i + 8] & 2)) fail('UNSUPPORTED_MEDIA')
    const size = png ? bytes.readUInt32BE(i) : bytes.readUInt32LE(i + 4)
    i += size + (png ? 12 : 8 + size % 2)
    if (type === 'IEND') break
  }
  if (i !== bytes.length || (png && type !== 'IEND')) fail()
}

// Private immutable objects only. Never let FFmpeg autodetect a playlist, image
// sequence, concat script, protocol or other demuxer that can open more files.
export async function localObject(file, kind, prior) {
  if (typeof file !== 'string' || !isAbsolute(file) || /^(?:[\\/]{2}|\\)/.test(file) || file.slice(2).includes(':')) fail('UNSUPPORTED_MEDIA')
  const st = await lstat(file).catch(() => null)
  if (!st?.isFile() || st.size < 12 || (prior && (prior.bytes !== st.size || prior.modified !== st.mtimeMs))) fail()
  const fd = await open(file, 'r').catch(() => fail())
  try {
    const header = Buffer.alloc(16)
    await fd.read(header, 0, 16, 0)
    const tag = header.toString('latin1')
    let demuxer
    if (header.readUInt16BE() === 0xffd8 && header[2] === 0xff) demuxer = 'jpeg_pipe'
    else if (tag.startsWith('\x89PNG\r\n\x1a\n')) demuxer = 'png_pipe'
    else if (tag.startsWith('RIFF') && tag.slice(8, 12) === 'WEBP') demuxer = 'webp_pipe'
    else if (tag.startsWith('RIFF') && tag.slice(8, 12) === 'WAVE') demuxer = 'wav'
    else if (tag.startsWith('fLaC')) demuxer = 'flac'
    else if (kind === 'audio' && (tag.startsWith('ID3') || (header.readUInt16BE() & 0xffe6) === 0xffe2)) demuxer = 'mp3'
    else if (tag.slice(4, 8) === 'ftyp') demuxer = 'mov'
    else if (header.readUInt32BE() === 0x1a45dfa3) demuxer = 'matroska'
    if (!demuxer || (prior && prior.demuxer !== demuxer) || (kind === 'image') !== stillFormats.includes(demuxer)) fail('UNSUPPORTED_MEDIA')
    if (!prior && kind === 'image') {
      if (st.size > 64 * MiB) fail('READ_LIMIT', { stage: 'OBJECT', reason: 'OBJECT_BYTES', actual: st.size, limit: 64 * MiB })
      checkImage(await fd.readFile(), demuxer)
    }
    return { demuxer, bytes: st.size, modified: st.mtimeMs, changed: st.ctimeMs, dev: st.dev, ino: st.ino }
  } finally { await fd.close() }
}

export function sourceArgs(file, { demuxer }, threads = 2) {
  if (!integer(threads) || threads < 2 || threads > 4) fail('READ_LIMIT')
  const formats = demuxer === 'mov' ? 'mov,mp4,m4a,3gp,3g2,mj2' : demuxer === 'matroska' ? 'matroska,webm' : demuxer
  return ['-f', demuxer, '-format_whitelist', formats, '-protocol_whitelist', 'file', '-max_streams', '8', '-threads', String(threads),
    '-max_pixels', String(MAX_PIXELS), '-err_detect', 'crccheck+explode',
    ...(demuxer === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []), '-i', file]
}

async function probe(ctx, entries, args = [], stage = 'STREAMS') {
  const data = await runMedia(ctx.ffprobe, [...args, '-show_entries', entries, '-of', 'json=compact=1', ...ctx.source],
    { signal: ctx.signal, maxBytes: 2 * MiB, timeout: ioTime(ctx.object.bytes), stage })
  try { return JSON.parse(data) } catch { fail() }
}

const streamInfo = 'stream=index,id,profile,codec_type,codec_name,bits_per_raw_sample,channels,sample_rate,initial_padding,channel_layout,time_base,start_pts,duration_ts,nb_frames,width,height,pix_fmt,sample_aspect_ratio,color_transfer,color_primaries,color_space,color_range' +
  ':stream_disposition=attached_pic:stream_side_data=rotation,displaymatrix'
const frameInfo = 'frame=stream_index,pts,duration,pkt_duration,width,height,nb_samples:frame_side_data=rotation,displaymatrix'

function track(stream) {
  const [num, den] = stream.time_base.split('/').map(Number)
  if (!integer(num) || !integer(den) || num <= 0 || den <= 0) fail('TIME_UNVERIFIED')
  return { stream, num, den, pts: [], keys: [], count: 0 }
}

// Count packets and check decode continuity without decoding the entire movie or
// writing images. DTS is *only* a discontinuity check, never a display clock.
function packet(t, fields, object) {
  const [, p, d, len, size, pos, flags] = fields
  if (++t.count > 2_000_000) fail('READ_LIMIT', { stage: 'PACKETS', reason: 'PACKET_COUNT', actual: t.count, limit: 2_000_000 })
  if (!flags || flags.includes('C') || !(+size > 0) || (+pos >= 0 && +pos + +size > object.bytes)) fail()
  const rawPts = +p
  // MP3 reports encoder delay and end padding on packets, not necessarily
  // stream.initial_padding. Only trust boundary trims, never a midstream gap.
  if (object.demuxer === 'mp3') {
    if (t.trimEnd || fields.length > 9 || (+fields[7] && t.count !== 1)) fail('TIME_UNVERIFIED')
    if (fields[7] || fields[8]) {
      const head = Number(fields[7]), tail = Number(fields[8])
      if (![head, tail].every(n => integer(n) && n >= 0 && n <= 65535)) fail('TIME_UNVERIFIED')
      if (head) t.trimStart = head
      if (tail) t.trimEnd = tail
    }
  }
  // Earliest packet time including discarded priming. Only an audio stream
  // can declare (and let its decoder apply) an initial_padding trim.
  if (t.stream.codec_type === 'audio' && integer(rawPts) &&
      (t.rawFirst === undefined || rawPts < t.rawFirst)) t.rawFirst = rawPts
  if (object.demuxer === 'mov' && t.stream.codec_name === 'aac') {
    // Evidence for a narrow edit-rounding case only, never a tolerance for
    // gaps. Check discarded priming too, before the normal DTS checks.
    if (rawPts !== +d || rawPts !== (t.aacNext ?? -1024) || flags.includes('D') !== (t.count === 1) ||
        (+len !== 1024 && (+len !== 1025 || t.count < 3))) t.irregularAac = true
    t.aacNext = rawPts + +len
  }
  if (flags.includes('D')) {
    // edit-list preroll / discarded codec priming. Remember how many packets
    // a bounded frame probe has to pass before its first decoded frame.
    t.discarded = (t.discarded ?? 0) + 1
    return
  }
  const pts = rawPts, dts = +d, duration = +len
  // QuickTime's fixed-width PCM tables can count individual sample frames,
  // while the demuxer groups them into packets. Prove that convention from
  // the byte width, native time base and contiguous PTS of every packet.
  if (object.demuxer === 'mov' && t.stream.codec_type === 'audio') {
    const pcm = /^pcm_[suf](8|16|24|32|64)(?:le|be)?$/.exec(t.stream.codec_name)
    if (pcm && t.num * +t.stream.sample_rate === t.den) {
      const frameBytes = +pcm[1] / 8 * t.stream.channels
      if (!integer(duration) || duration <= 0 || !integer(frameBytes) || frameBytes <= 0 ||
          +size !== duration * frameBytes || (t.pcmNext !== undefined && t.pcmNext !== pts)) fail('TIME_UNVERIFIED')
      t.pcmSamples = (t.pcmSamples ?? 0) + duration
      t.pcmNext = pts + duration
    }
  }
  if (!integer(pts) || (integer(dts) && dts < t.dts)) fail('TIME_UNVERIFIED')
  if ((object.demuxer === 'mov' || t.stream.codec_type === 'audio') && integer(t.nextDts) && dts > t.nextDts + 1) fail('TIME_UNVERIFIED')
  t.dts = dts
  t.nextDts = duration > 0 ? dts + duration : null
  if (t.maxPts === undefined || pts > t.maxPts) {
    t.maxPts = pts
    t.lastDuration = duration
  }
  if (t.stream.codec_type === 'video') {
    t.pts.push(pts)
    if (flags.includes('K')) t.keys.push(pts)
  } else if (t.first === undefined) {
    t.first = pts
    t.firstDuration = duration
  }
}

async function scan(ctx, tracks) {
  let tail = ''
  function onData(chunk) {
    const lines = (tail + chunk.toString('ascii')).split('\n')
    tail = lines.pop()
    if (tail.length > 4096) fail()
    for (const line of lines) {
      const fields = line.trimEnd().split('|')
      if (!fields[0]) continue
      const t = tracks.get(+fields[0])
      if (t) packet(t, fields, ctx.object)
      else if (ctx.subtitles && Object.hasOwn(ctx.subtitles, +fields[0])) ++ctx.subtitles[+fields[0]]
    }
  }
  const trims = ctx.object.demuxer === 'mp3' ? 'skip_samples,discard_padding' : ''
  await runMedia(ctx.ffprobe, ['-show_entries', 'packet=stream_index,pts,dts,duration,size,pos,flags:packet_side_data=' + trims,
    '-of', 'compact=p=0:nk=1', ...ctx.source], { signal: ctx.signal, onData, maxBytes: 160 * MiB, timeout: ioTime(ctx.object.bytes, 90_000), stage: 'PACKETS' })
  if (tail) onData(Buffer.from('\n'))
}

// Keep runs of equal PTS differences, not an assumed FPS. A variable-rate run
// or the last packet can have a display duration different from its DTS delta.
function intervals(pts, end) {
  const runs = []
  let step, lo = Infinity, hi = 0
  for (let i = 0; i < pts.length; ++i) {
    const dt = (pts[i + 1] ?? end) - pts[i]
    if (!(dt > 0)) fail('TIME_UNVERIFIED')
    if (i + 1 < pts.length) { lo = Math.min(lo, dt); hi = Math.max(hi, dt) }
    if (runs.length <= 64 && step !== dt) runs.push([i, pts[i], step = dt])
  }
  // Avoid a nested JS array per frame and an expensive graph clone on a
  // long variable-rate track. All input ticks are proven safe integers.
  return { ...(runs.length <= 64 ? { runs } : { points: Float64Array.from(pts) }),
    ...(pts.length > 1 && { cadence: [lo, hi] }) }
}

// The number of ticks a declared initial_padding trims from the head of an
// audio stream. FFmpeg's av_rescale_q rounds to nearest (halves away from
// zero); padding is non-negative, so a rounded half goes up.
function paddingTicks(stream, num, den) {
  const pad = Number(stream.initial_padding), rate = Number(stream.sample_rate)
  if (!integer(pad) || pad <= 0 || !integer(rate) || rate <= 0) return null
  const a = BigInt(pad) * BigInt(den), b = BigInt(rate) * BigInt(num)
  if (b <= 0n) return null
  const ticks = Number((2n * a + b) / (2n * b))
  return integer(ticks) && ticks > 0 ? ticks : null
}

// A positive MP4 edit may clear the demuxer's initial_padding even when
// the decoder consumes the dOps pre-skip. Require the actual OpusHead and
// both sides of the decoded first packet. Never infer it from a gap alone.
async function opusHead(ctx, t, frames) {
  const s = t.stream, first = frames[0]
  if (s.initial_padding !== 0 || t.discarded || t.first !== t.rawFirst || t.first !== s.start_pts ||
      t.first <= 0 || first.pts + first.nb_samples !== t.first + t.firstDuration ||
      frames[1]?.pts !== t.first + t.firstDuration || ![1, 2].includes(s.channels)) return false
  const report = await probe(ctx, 'stream=index,extradata_size,extradata',
    ['-select_streams', String(s.index), '-show_data'], 'TRACK_HEAD')
  const stream = report.streams?.[0]
  if (stream?.index !== s.index || stream.extradata_size !== 19) return false
  const dump = stream.extradata?.match(/^\n00000000: ((?:[\da-f]{4} ){7}[\da-f]{4})  [^\n]*\n00000010: ([\da-f]{4} [\da-f]{2})  /i)
  if (!dump) return false
  const b = Buffer.from((dump[1] + dump[2]).replaceAll(' ', ''), 'hex')
  return b.subarray(0, 8).equals(Buffer.from('OpusHead')) && b[8] === 1 && b[9] === s.channels &&
    b[18] === 0 && b.readUInt16LE(10) === first.pts - t.rawFirst
}

async function checkTrack(ctx, t) {
  const { stream: s, num, den, maxPts } = t
  const video = s.codec_type === 'video'
  if (!t.count || maxPts === undefined) fail()
  const pcm = t.pcmSamples && !t.discarded && +s.nb_frames === t.pcmSamples && s.duration_ts === t.pcmSamples
  if (+s.nb_frames > 0 && +s.nb_frames !== t.count && !pcm) {
    fail('INTEGRITY_FAILED', { stage: 'PACKETS', reason: 'PACKET_COUNT', expected: +s.nb_frames, actual: t.count })
  }
  if (video) {
    t.pts.sort((a, b) => a - b)
    t.first = t.pts[0]
  }
  const packetFirst = t.first
  // The edited stream end takes precedence over a reordered packet's duration.
  let end = s.duration_ts > 0 ? (s.start_pts ?? packetFirst) + s.duration_ts : maxPts + t.lastDuration
  if (ctx.object.demuxer === 'mp3') {
    const ticks = samples => samples * den / (num * Number(s.sample_rate))
    const start = packetFirst + ticks(t.trimStart ?? 0)
    const stop = maxPts + t.lastDuration - ticks(t.trimEnd ?? 0)
    if (!integer(start) || !integer(stop) || (s.start_pts != null && start !== s.start_pts) ||
        (s.duration_ts > 0 && end !== stop)) fail('TIME_UNVERIFIED')
    end = stop
  }
  if (!integer(end * num) || end <= maxPts || !integer(packetFirst * num) || (end - packetFirst) * num / den > 7 * 86400) fail('TIME_UNVERIFIED')
  const videoClock = () => {
    const keys = t.keys.length > 64 ? Float64Array.from(t.keys).sort() : t.keys.sort((a, b) => a - b)
    return { stream: s.index, num, den, first: packetFirst, end, count: t.pts.length, ...intervals(t.pts, end), keys }
  }
  // Ingest cannot publish until the raster pass checks *every* frame's PTS,
  // dimensions and total count against these packets. Do not decode the last
  // GOP twice or mistake a 4096-packet seek window for the end of a long GOP.
  // Standalone probes still require their own independent decoder checks.
  if (video && ctx.verifyInRaster) return videoClock()
  // Independent decoder windows: a single multi-interval probe can finish
  // after the first flush without ever seeking to the tail (even on exit 0).
  const tail = Math.max(packetFirst, maxPts - 1) * num / den
  const window = (range, selected = true) => probe(ctx, frameInfo,
    [...(selected ? ['-select_streams', String(s.index)] : []), ...(range ? ['-read_intervals', range] : [])],
    range && !range.startsWith('%') ? 'TRACK_TAIL' : 'TRACK_HEAD')
  // A bare '%' interval intermittently yielded an empty successful JSON result
  // for valid fragmented MP4. Omit it on short clips; bound both longer probes.
  const split = tail > 0 && t.count > 64
  // A bounded first window must also cover the discarded preroll packets:
  // ffprobe counts them toward the interval's packet budget, so a fixed 16
  // yields no decoded frame at all for an edited audio track with >=16 of
  // them (a common AAC-in-MP4 priming/edit-list case).
  const budget = Math.min(2_000_000, (t.discarded ?? 0) + 16)
  const frames = (await window(split ? `%+#${budget}` : null)).frames?.filter(f => f.stream_index === s.index) ?? []
  let ending = frames
  if (split) {
    // Keep the selected-stream tail probe for video (it anchors the seek on
    // the video index). Seeking an edited AAC track directly can land past
    // the end or report a shifted PTS. Retry an audio tail from a safe margin
    // before it (the direct audio seek can land late by part of a second),
    // then with the default seek anchor, keeping only this stream's frames.
    const readTail = async (start, selected) =>
      ((await window(`${start}%+#4096`, selected)).frames ?? []).filter(f => f.stream_index === s.index)
    ending = ((await window(`${tail.toFixed(6)}%+#4096`)).frames ?? []).filter(f => f.stream_index === s.index)
    if (!video && (!ending.length || ending.at(-1).pts !== maxPts)) {
      for (const [start, selected] of [[Math.max(0, tail - 5).toFixed(6), true], [Math.max(0, tail - 10).toFixed(6), true],
        [tail.toFixed(6), false], [Math.max(0, tail - 5).toFixed(6), false]]) {
        ending = await readTail(start, selected)
        if (ending.length && ending.at(-1).pts === maxPts) break
      }
    }
  }
  const last = ending?.at(-1)
  const decodedFirst = frames[0]?.pts
  if (!last || !integer(decodedFirst) || !integer(last.pts)) fail('TIME_UNVERIFIED')
  const opus = !video && ctx.object.demuxer === 'mov' && s.codec_name === 'opus' && Number(s.sample_rate) === 48000 &&
    num === 1 && den === 48000 && s.duration_ts > 0 && +s.nb_frames === t.count
  let first = packetFirst
  if (video) {
    if (decodedFirst !== first || last.pts !== maxPts || [frames[0], last].some(f => f.width !== s.width || f.height !== s.height)) fail()
    const base = t.pts.length - ending.length
    if ((!split && base !== 0) || ending.some((f, i) => f.pts !== t.pts[base + i])) fail('TIME_UNVERIFIED')
  } else {
    if (decodedFirst !== first) {
      // AAC priming (and an MP4 edit list) can trim the head of the first
      // kept packet. The decoder applies that trim and reports the audible
      // presentation start as the first decoded frame. Accept a later start
      // only when the stream's declared initial_padding accounts for exactly
      // that offset from the earliest packet; an unexplained gap still fails.
      const padding = paddingTicks(t.trimStart ? { ...s, initial_padding: t.trimStart } : s, num, den)
      if (decodedFirst <= first || t.rawFirst === undefined ||
          (!(padding !== null && decodedFirst === t.rawFirst + padding) && !(opus && await opusHead(ctx, t, frames)))) fail('TIME_UNVERIFIED')
      first = decodedFirst
    }
    if (!last.nb_samples || (last.pts !== maxPts && last.pts + (last.duration ?? last.pkt_duration) !== end)) fail()
  }
  if (!(end > first) || !integer(first * num)) fail('TIME_UNVERIFIED')
  // Only a partial final packet whose presentation duration is independently
  // consistent across the stream, packet table and decoded frame qualifies.
  const opusTail = opus && last.pts === maxPts && t.lastDuration > 0 && last.pts + t.lastDuration === end &&
    last.duration === t.lastDuration && last.nb_samples > t.lastDuration && last.nb_samples <= 5760
  const edit = !video && s.codec_name === 'aac' && await aacEdit(ctx, t, first, end, last)
  return video ? videoClock() : { stream: s.index, num, den, first, end: edit ? edit.samples : end,
    ...(edit && { aacEdit: edit }),
    ...(opusTail && { opusTail: { pts: maxPts, samples: last.nb_samples, keep: t.lastDuration } }) }
}

export function seconds(clock, tick) {
  // Subtract the shared program origin in ticks, before rounding to JS seconds.
  const [a, b] = clock.origin
  if (clock.den === b) return (tick * clock.num - a) / b
  return Number(BigInt(tick * clock.num) * BigInt(b) - BigInt(a) * BigInt(clock.den)) / (b * clock.den)
}

export async function inspectClock(file, { kind, signal, ffprobe, verifyInRaster = false }) {
  if (signal?.aborted) fail('CANCELED')
  if (!['image', 'video', 'audio'].includes(kind)) fail('UNSUPPORTED_MEDIA')
  const object = await localObject(file, kind)
  const ctx = { object, file, signal, ffprobe, source: sourceArgs(file, object), verifyInRaster }
  const image = kind === 'image'
  const { streams, frames, chapters } = image
    ? await probe(ctx, `${streamInfo}:${frameInfo}:frame_tags=Orientation`, ['-read_intervals', '%+#2'])
    : await probe(ctx, streamInfo + ':chapter=id').catch(async error => {
      if (error?.code !== 'READ_LIMIT' || error?.diagnostic?.reason !== 'OUTPUT_BYTES') throw error
      return { ...await probe(ctx, streamInfo), chapters: null }
    })
  const visuals = streams.filter(s => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const sounds = streams.filter(s => s.codec_type === 'audio')
  if (visuals.length !== Number(kind !== 'audio') || sounds.length > 1 || (image && sounds.length)) fail('UNSUPPORTED_MEDIA')
  if (kind === 'audio' && !sounds.length) fail('MISSING_REQUIRED')
  const [visual] = visuals, [sound] = sounds
  if (object.demuxer === 'mp3' && sound?.codec_name !== 'mp3') fail('UNSUPPORTED_MEDIA')
  const meta = { ...object, kind, hasAudio: !!sound, hasVideo: !!visual, duration: 0,
    embeddedSubtitles: streams.filter(s => s.codec_type === 'subtitle').length,
    videoCodec: visual?.codec_name, videoDepth: Number(visual?.bits_per_raw_sample) || undefined,
    pixelFormat: visual?.pix_fmt, colorSpace: visual?.color_space, colorRange: visual?.color_range,
    colorTransfer: visual?.color_transfer, colorPrimaries: visual?.color_primaries,
    audioCodec: sound?.codec_name, channels: sound?.channels, channelLayout: sound?.channel_layout, sampleRate: Number(sound?.sample_rate) || undefined,
    audioDepth: Number(sound?.bits_per_raw_sample) || undefined }
  if (image) {
    if (frames?.length !== 1 || frames[0].width !== visual.width || frames[0].height !== visual.height) fail()
    return { meta, visual, frame: frames[0] }
  }
  const tracks = new Map([...visuals, ...sounds].map(s => [s.index, track(s)]))
  if (meta.embeddedSubtitles) {
    meta.subtitlePackets = ctx.subtitles = Object.fromEntries(streams.filter(s => s.codec_type === 'subtitle').map(s => [s.index, 0]))
  }
  if (chapters === null || chapters?.length) meta.embeddedChapters = chapters?.length ?? -1
  await scan(ctx, tracks)
  const clocks = []
  for (const t of tracks.values()) clocks.push(await checkTrack(ctx, t))
  const first = clocks.reduce((a, b) => BigInt(a.first * a.num) * BigInt(b.den) <= BigInt(b.first * b.num) * BigInt(a.den) ? a : b)
  for (const clock of clocks) {
    clock.origin = [first.first * first.num, first.den]
    const name = clock.stream === visual?.index ? 'video' : 'audio'
    meta[name + 'Clock'] = clock
    meta[name + 'Start'] = seconds(clock, clock.first)
    meta[name + 'End'] = seconds(clock, clock.end)
    meta.duration = Math.max(meta.duration, meta[name + 'End'])
  }
  return { meta, visual }
}

// The page offset is an ordinal, never a rounded timestamp. Binary lookup on
// the measured runs makes late pages and long CFR tracks cheap to revisit.
export function floorIndex(list, before) {
  let lo = 0, hi = list.length
  while (lo < hi) {
    const i = (lo + hi) >>> 1
    if (before(list[i])) lo = i + 1
    else hi = i
  }
  return lo - 1
}

export function pointAt(c, index) {
  if (index === c.count) return c.end
  if (c.points) return c.points[index]
  const [base, pts, dt] = c.runs[floorIndex(c.runs, ([i]) => i <= index)]
  return pts + dt * (index - base)
}

export function frameAt(c, time) {
  let lo = 0, hi = c.count
  while (lo < hi) {
    const i = (lo + hi) >>> 1
    if (seconds(c, pointAt(c, i)) <= time) lo = i + 1
    else hi = i
  }
  return lo - 1
}

// Lower bound in the *display* clock. Never advance the timestamp of a
// held frame to make it fit a request for frames starting inside a window.
export function startingAt(c, time) {
  const i = frameAt(c, time)
  return i < 0 ? 0 : seconds(c, pointAt(c, i)) < time ? i + 1 : i
}

// Respect the caller's decimal step, e.g. .1 + 2*.1 must not miss a .3 cut.
function decimals(a, b) {
  const digits = n => {
    const [mantissa, exponent = 0] = String(n).split('e')
    return [BigInt(mantissa.replace('.', '')), (mantissa.split('.')[1]?.length || 0) - exponent]
  }
  const [x, p] = digits(a), [y, q] = digits(b), s = Math.max(p, q)
  return [x * 10n ** BigInt(s - p), y * 10n ** BigInt(s - q), s]
}
function stepped(a, step) {
  const [start, delta, s] = decimals(a, step)
  return n => Number(`${start + delta * BigInt(n)}e-${s}`)
}

// Keep the native tick, decimal side-track offset and sample index rational
// until comparison on the program axis. Used for both navigation and PCM.
function fraction(clock, tick, shift = 0) {
  const [a, b] = clock.origin.map(BigInt), den = BigInt(clock.den)
  const [offset, , p] = decimals(shift, 0), factor = 10n ** BigInt(p)
  const ticks = BigInt(tick) * BigInt(clock.num) * b - a * den
  return [ticks * factor + offset * den * b, den * b * factor]
}
function ratio(a, b) {
  if (a <= 9007199254740991n && a >= -9007199254740991n && b <= 9007199254740991n) return Number(a) / Number(b)
  const digits = Math.max(40, String(b).length + 25)
  return Number(`${a * 10n ** BigInt(digits) / b}e-${digits}`)
}
export function sampleClock(clock, rate, shift = 0) {
  const [a, b] = fraction(clock, clock.first, shift), sr = BigInt(rate)
  const [last, den] = fraction(clock, clock.end, shift)
  const at = i => ratio(a * sr + BigInt(i) * b, b * sr)
  return { at, start: at(0), end: ratio(last, den) }
}

export function binEdges([a, b], count, nativeEnd) {
  const [first, last, s] = decimals(a, b)
  const n = BigInt(count)
  // Interpolate in decimal before the one conversion to binary seconds.
  // Do not fudge absolute half-open comparisons with an epsilon.
  const exactEnd = nativeEnd && a === 0 ? fraction(nativeEnd, nativeEnd.end) : null
  return Array.from({ length: count + 1 }, (_, i) => {
    if (i === 0) return a
    if (i === count) return b
    if (exactEnd) return ratio(exactEnd[0] * BigInt(i), exactEnd[1] * n)
    const value = (first * n + (last - first) * BigInt(i)) * (10n ** 40n) / n
    return Number(`${value}e-${s + 40}`)
  })
}

export function page(meta, { at, span, step, all = false, starts = false, limit, offset = 0 }) {
  const invalid = () => fail('INVALID_VIEW')
  if (typeof starts !== 'boolean' || (starts && !all)) invalid()
  if (!integer(limit) || limit < 1 || limit > 6 || !integer(offset) || offset < 0 || typeof all !== 'boolean') invalid()
  if (meta.kind === 'image') {
    if (at !== undefined || span !== undefined || step !== undefined || all || offset) invalid()
    return { frames: [{ requested: null, start: null, end: null }] }
  }
  const c = meta.videoClock
  if (!c) fail('UNSUPPORTED_MEDIA')
  const valid = t => Number.isFinite(t) && t >= meta.videoStart && t < meta.videoEnd
  const frames = []
  let sample, stop, first
  if (at !== undefined) {
    if (span !== undefined || step !== undefined || all || !Array.isArray(at) || !at.length || at.length > 100_000) invalid()
    for (const t of at) if (!valid(t)) invalid()
    sample = i => at[i]
  } else {
    if (!Array.isArray(span) || span.length !== 2 || !valid(span[0]) || !Number.isFinite(span[1]) ||
        span[1] <= span[0] || span[1] > meta.videoEnd || all === (step !== undefined)) invalid()
    stop = span[1]
    if (all) first = starts ? startingAt(c, span[0]) : frameAt(c, span[0])
    else {
      if (!Number.isFinite(step) || step <= 0) invalid()
      if ((stop - span[0]) / step > Number.MAX_SAFE_INTEGER) fail('READ_LIMIT')
      sample = stepped(span[0], step)
    }
  }
  for (let i = offset; i <= offset + limit; ++i) {
    const requested = all ? null : sample(i)
    if (!all && (requested === undefined || requested >= stop)) break
    const index = all ? first + i : frameAt(c, requested)
    if (index >= c.count) break
    const pts = pointAt(c, index), start = seconds(c, pts)
    if (all && start >= stop) break
    if (frames.length === limit) return { frames, next: i }
    frames.push({ requested, pts, start, end: seconds(c, pointAt(c, index + 1)) })
  }
  if (!frames.length && !(starts && !offset)) invalid()
  return { frames }
}

import { endianness } from 'node:os'
import { fail, localObject, MediaError, runMedia, sampleClock, seconds, sourceArgs } from './clock.mjs'
import { ioTime } from './resources.mjs'

// Interleaved *positions* retain both the channel and exact sample ordinal.
// Rows contain [active samples, peak position, max first difference, position,
// strongest adjacent RMS change, position, ...[sum of squares, peak] per channel].
// No PCM, paths, decoder messages or model interpretations survive the scan.
const ACTIVE = 0, PEAK_AT = 1, EDGE = 2, EDGE_AT = 3, CHANGE = 4, CHANGE_AT = 5, BASE = 6
const MAX_BYTES = 32 << 20
const LE = endianness() === 'LE'
const integer = Number.isSafeInteger
const round = x => Math.round(x * 1000) / 1000
const db = (x, multiplier) => x === 0 ? null : round(multiplier * Math.log10(x))
const badClock = () => fail('TIME_UNVERIFIED')
const badAudio = () => fail('AUDIO_DECODE_FAILED')

// Shared with exact cuts: one native tick -> sample conversion and one
// discontinuity bound for the whole scan and the local decoder.
export function sampleBounds(c, rate) {
  // Match av_rescale_q (nearest, ties away from zero), including negative PTS.
  const scale = ticks => Math.sign(ticks) * Number((BigInt(Math.abs(ticks)) * BigInt(c.num) * BigInt(rate) + BigInt(c.den) / 2n) / BigInt(c.den))
  const first = scale(c.first), expected = scale(c.end - c.first), tick = c.num * rate / c.den
  if (!integer(first) || !integer(first + expected) || expected <= 0) badClock()
  // Matroska's final packet duration can be truncated to ticks independently
  // of its rounded PTS. Keep the actual samples, not synthetic tick padding.
  const tolerance = tick > 1 ? Math.ceil(2 * tick) : 0
  // A remuxed AAC frame may decode its full sample count even when the
  // container declares a few samples fewer for it (e.g. Bilibili MP4 stts).
  // The decoded stream is still continuous; only the container timestamps
  // drift by that sub-millisecond amount. Bound it well below one codec
  // frame and reject any larger jump so a dropped or overlapped frame fails.
  const jitter = Math.max(Math.ceil(tolerance ? tick : 0), Math.ceil(rate / 1000))
  return { first, expected, tick, tolerance, jitter }
}

function timing(meta, item) {
  const { audioClock: c, sampleRate: rate, channels } = meta
  if (!integer(rate) || rate <= 0 || rate > 384000 || !integer(channels) || channels <= 0 || channels > 32) fail('UNSUPPORTED_MEDIA')
  if (!c || !Array.isArray(c.origin) || c.origin.length !== 2 || ![c.first, c.end, c.num, c.den, c.stream, ...c.origin].every(integer) ||
      c.stream < 0 || c.stream >= 8 || c.num <= 0 || c.den <= 0 || c.origin[1] <= 0 || c.end <= c.first ||
      !integer(c.first * c.num) || !integer(c.end * c.num) || !integer(c.end - c.first)) badClock()
  const start = seconds(c, c.first), end = seconds(c, c.end)
  if (start !== meta.audioStart || end !== meta.audioEnd || !(end > start) || end - start > 7 * 86400) badClock()
  const offset = item.audio ? item.audioOffset ?? null : 0
  if ((offset !== null && !Number.isFinite(offset)) || (!item.audio && item.audioOffset != null && item.audioOffset !== 0) ||
      start + (offset ?? 0) >= end + (offset ?? 0)) fail('SYNC_UNVERIFIED')
  const time = sampleClock(c, rate, offset ?? 0)
  const aac = (meta.demuxer === 'mov' || meta.demuxer === 'matroska') && meta.audioCodec === 'aac'
  const opusTail = meta.demuxer === 'mov' && meta.audioCodec === 'opus' && rate === 48000 && c.num === 1 && c.den === rate && c.opusTail
  return { ...sampleBounds(c, rate), aac, opusTail, offset, ...time }
}

function sampleTime(s) {
  const [num, den] = s.timeBase
  return sampleClock({ first: s.firstPts, end: s.endPts, origin: s.origin, num, den }, s.sampleRate, s.offset ?? 0).at
}

// Encoder-input stats are written on fd 2, independently of the binary pipe.
// Compare decoder PTS in the *source* timebase as well as the sample clock:
// a plausible total length alone cannot detect an internal skip and overlap.
function monitor({ audioClock: c, sampleRate, demuxer }, clock) {
  let tail = '', frames = 0, samples = 0, lastSize = 0, lastPts = 0, drift = 0
  let headSize, step, regular = true, whole = true
  const row = /^A (\d+) (-?\d+) 1\/(\d+) (\d+) (\d+) (-?\d+) (\d+)\/(\d+)\r?$/
  function onReport(chunk) {
    const lines = (tail + chunk.toString('latin1')).split('\n')
    tail = lines.pop()
    if (tail.length > 160) badAudio()
    for (const line of lines) {
      const record = line.length <= 160 && row.exec(line)
      if (!record) badAudio()
      const fields = record.slice(1).map(Number)
      const [n, pts, rate, count, before, src, num, den] = fields
      if (!fields.every(integer) || n !== frames || count < 1 || rate !== sampleRate || num !== c.num || den !== c.den) badClock()
      // Diagnostics: zero-based decoded frame, native source PTS ticks, and
      // expected/actual/limit in per-channel samples, never raw decoder output.
      if (before !== samples) fail('AUDIO_GAP', { reason: 'AUDIO_COUNT', frame: n, pts: src, expected: samples, actual: before, limit: 0 })
      const position = (src - c.first) * clock.tick, deviation = position - samples
      if (c.aacEdit && (count !== 1024 || pts !== src || (n && src - lastPts !== 1024 && src - lastPts !== 1025))) whole = false
      const limit = n ? clock.jitter : 0
      const sourceBad = Math.abs(deviation) > limit || (n ? src < lastPts : src !== c.first)
      if (sourceBad || Math.abs(pts - clock.first - samples) > limit) {
        fail('AUDIO_GAP', { reason: 'AUDIO_PTS', frame: n, pts: src, expected: samples,
          actual: sourceBad ? Math.round(position) : pts - clock.first, limit })
      }
      if (!n) headSize = count
      else {
        step = src - lastPts
        if (n === 1 ? step !== headSize : lastSize !== 1024 || step > lastSize) regular = false
      }
      drift = Math.max(drift, Math.abs(deviation))
      if (++frames > 2_000_000) fail('READ_LIMIT', { reason: 'FRAME_COUNT', actual: frames, limit: 2_000_000 })
      if (count > 1_048_576) fail('READ_LIMIT', { reason: 'AUDIO_COUNT', frame: n, actual: count, limit: 1_048_576 })
      samples += count
      lastSize = count
      lastPts = src
    }
  }
  function finish(bytes, channels) {
    if (tail || !frames || bytes !== samples * channels * 8) badAudio()
    const extra = samples - clock.expected
    // Fragmented MP4 and Matroska AAC may decode a full final access unit
    // even though the edited timeline ends partway through it. Never cover
    // an extra unit.
    const tailProof = clock.opusTail
    const trimmed = tailProof && tailProof.pts === lastPts && tailProof.samples === lastSize &&
      tailProof.keep === c.end - lastPts && tailProof.keep > 0 && extra === lastSize - tailProof.keep && !drift
    const edited = (clock.aac || trimmed) && extra > 0 && extra < lastSize && lastPts < c.end
    if (!edited && (Math.abs(extra) > clock.tolerance || (clock.aac && extra > 0))) {
      fail('AUDIO_GAP', { reason: 'AUDIO_COUNT', expected: clock.expected, actual: samples, limit: clock.tolerance })
    }
    const remaining = (c.end - lastPts) * clock.tick, limit = clock.tolerance ? clock.tick : 0
    // AAC copied from millisecond Matroska to MP4 can retain complementary
    // priming and end trims, with an early short PTS step. The last packet
    // then starts early by the *already checked* drift. Require exact decoded
    // length, complete interior access units, no stretched step, and a final
    // full step. Neither a missing sample nor a new jump at EOF qualifies.
    const complementary = clock.aac && demuxer === 'mov' && clock.tick === 1 && !extra && regular &&
      headSize + lastSize === 1024 && step === 1024 && remaining > lastSize && remaining - lastSize <= headSize
    // The packet table, unedited media duration, one rounded edit and every
    // decoded unit must all agree. Return real sample ordinals, never elst
    // padding. Preserve all three ends for inspection and repeatable cuts.
    const edit = c.aacEdit
    const rounded = edit && clock.aac && demuxer === 'mov' && clock.tick === 1 && !extra && whole &&
      samples === frames * 1024 && edit.samples === samples && edit.packetEnd === lastPts + lastSize &&
      edit.packetEnd - samples === drift && edit.declaredEnd > edit.packetEnd && edit.declaredEnd - samples <= clock.jitter &&
      edit.ticks === Math.ceil(edit.packetEnd * edit.scale / sampleRate) && edit.declaredEnd === Math.round(edit.ticks * sampleRate / edit.scale)
    if (edit ? !rounded : !edited && !complementary && Math.abs(remaining - lastSize) > limit) {
      fail('AUDIO_GAP', { reason: 'AUDIO_TAIL', frame: frames - 1, pts: lastPts,
        expected: Math.round(remaining), actual: lastSize, limit: Math.ceil(limit) })
    }
    return { frames, decodedSamples: samples, samples: edited ? clock.expected : samples, ...(rounded && { aacEdit: { ...edit } }),
      ...(drift > 0 && { ptsDriftSamples: round(drift) }) }
  }
  return { onReport, finish }
}

function accumulator(meta, clock, maxBytes) {
  const { channels, sampleRate } = meta
  const stride = BASE + channels * 2, quantum = Math.max(1, Math.round(sampleRate / 50))
  const capacity = Math.floor((Math.min(maxBytes, MAX_BYTES) - 1536) / (8 * stride))
  if (!integer(maxBytes) || capacity < 1) fail('INDEX_LIMIT')
  // A partial AAC access unit may contain real nonzero codec padding. Its
  // bytes still count toward decoder verification, but never enter a bin.
  const cap = clock.expected + (clock.aac ? 0 : clock.tolerance)
  // Increase only storage granularity. All samples and every ~20 ms activity
  // and change decision still participate, including across row boundaries.
  const width = quantum * Math.ceil(cap / (capacity * quantum))
  const bins = new Float64Array(Math.ceil(cap / width) * stride)
  const energy = new Float64Array(channels), peaks = new Float64Array(channels)
  const previous = new Float64Array(channels), priorDb = new Float64Array(channels)
  let base = 0, ch = 0, peak = 0, first = 0, samples = 0, bytes = 0, rest
  function flush() {
    const size = samples - first
    let active = false
    for (let j = 0; j < channels; ++j) {
      if (!Number.isFinite(energy[j])) badAudio()
      const power = energy[j] / size, level = Math.max(-96, 10 * Math.log10(power))
      if (level >= -50 || peaks[j] >= 10 ** (-35 / 20)) active = true
      const delta = level - priorDb[j]
      if (first && Math.max(level, priorDb[j]) >= -60 && Math.abs(delta) >= 6 && Math.abs(delta) > Math.abs(bins[base + CHANGE])) {
        bins[base + CHANGE] = delta
        bins[base + CHANGE_AT] = first * channels + j
      }
      priorDb[j] = level
      const i = base + BASE + 2 * j
      bins[i] += energy[j]
      if (!Number.isFinite(bins[i])) badAudio()
      bins[i + 1] = Math.max(peaks[j], bins[i + 1])
      peaks[j] = energy[j] = 0
    }
    if (active) bins[base + ACTIVE] += size
    first = samples
    if (samples % width === 0) { base += stride; peak = 0 }
  }
  function onData(chunk) {
    bytes += chunk.length
    if (rest?.length) chunk = Buffer.concat([rest, chunk])
    const count = Math.floor(chunk.length / 8)
    rest = chunk.subarray(count * 8)
    const pcm = LE && chunk.byteOffset % 8 === 0 ? new Float64Array(chunk.buffer, chunk.byteOffset, count) : null
    for (let i = 0; i < count && samples < cap; ++i) {
      const x = pcm ? pcm[i] : chunk.readDoubleLE(8 * i)
      const abs = Math.abs(x), step = Math.abs(x - previous[ch])
      energy[ch] += x * x
      if (abs > peaks[ch]) peaks[ch] = abs
      if (abs > peak) {
        peak = abs
        bins[base + PEAK_AT] = samples * channels + ch
      }
      if (samples && step > bins[base + EDGE]) {
        bins[base + EDGE] = step
        bins[base + EDGE_AT] = samples * channels + ch
      }
      previous[ch] = x
      if (++ch === channels) {
        ch = 0
        if (++samples - first === quantum) flush()
      }
    }
  }
  function finish(report) {
    const coverage = report.finish(bytes, channels)
    if (ch || rest?.length || samples !== coverage.samples) {
      fail('AUDIO_GAP', { reason: 'AUDIO_COUNT', expected: coverage.samples, actual: samples, limit: 0 })
    }
    if (samples > first) flush()
    return { bins, width, quantum, coverage }
  }
  return { onData, finish }
}

function measure(data, lo, hi, start, end, at = sampleTime(data.summary)) {
  const { bins, summary: s } = data, { channels, sampleRate, blockSamples } = s
  const stride = BASE + 2 * channels, first = lo * blockSamples, stop = Math.min(s.samples, hi * blockSamples)
  const samples = stop - first
  const power = Array(channels).fill(0), peaks = Array(channels).fill(0)
  // Only the edge blocks can straddle a request boundary. Filter their
  // retained positions *before* ranking, not the level statistics. No
  // second maximum inside a single block can be reconstructed from this index.
  function inside(i, position) {
    if (i !== lo * stride && i !== (hi - 1) * stride) return true
    const t = at(Math.floor(position / channels))
    return t >= start && t < end
  }
  let peak = 0, located = 0, peakPos, edge = 0, edgePos, change = 0, changePos, active = 0
  for (let i = lo * stride; i < hi * stride; i += stride) {
    active += bins[i + ACTIVE]
    let blockPeak = 0
    for (let j = 0; j < channels; j++) {
      const p = i + BASE + 2 * j
      power[j] += bins[p]
      peaks[j] = Math.max(peaks[j], bins[p + 1])
      blockPeak = Math.max(blockPeak, bins[p + 1])
    }
    peak = Math.max(peak, blockPeak)
    if (blockPeak > located && inside(i, bins[i + PEAK_AT])) { located = blockPeak; peakPos = bins[i + PEAK_AT] }
    if (bins[i + EDGE] > edge && inside(i, bins[i + EDGE_AT])) { edge = bins[i + EDGE]; edgePos = bins[i + EDGE_AT] }
    if (Math.abs(bins[i + CHANGE]) > Math.abs(change) && inside(i, bins[i + CHANGE_AT])) {
      change = bins[i + CHANGE]; changePos = bins[i + CHANGE_AT]
    }
  }
  const total = power.reduce((a, b) => a + b, 0)
  if (!Number.isFinite(total)) badAudio()
  const result = { samples, silent: peak === 0, activeSeconds: active / sampleRate,
    peakDb: db(peak, 20), rmsDb: db(total / (samples * channels), 10) }
  if (channels > 1) {
    result.channelPeakDb = peaks.map(x => db(x, 20))
    result.channelRmsDb = power.map(x => db(x / samples, 10))
  }
  function mark(name, position, extra) {
    if (position === undefined) return
    const t = at(Math.floor(position / channels))
    if (t >= start && t < end) result[name] = { at: t, channel: position % channels + 1, ...extra }
  }
  mark('peak', peakPos, located < peak ? { db: db(located, 20) } : undefined)
  mark('edge', edgePos, { stepDb: db(edge, 20) })
  mark('change', changePos, { deltaDb: round(change) })
  return result
}

// A local energy maximum, not speech or an exact onset. Compare like-sized
// native activity blocks only. The three preceding log powers give the local
// median and MAD; power ratios implement dB differences without sorting or
// allocating a second series. Require at least 6 dB and three MAD of gain.
function strongestRise({ bins, summary: s }, lo, hi, time) {
  const stride = BASE + 2 * s.channels, floor = s.blockSamples * 10 ** -9.6
  const gate = s.blockSamples * 1e-6
  let best = 0, block, channel
  for (let i = lo; i < hi; i++) {
    for (let j = 0; j < s.channels; j++) {
      const p = i * stride + BASE + 2 * j, energy = bins[p]
      if (energy < gate || energy <= bins[p - stride] || energy < bins[p + stride]) continue
      const a = Math.max(floor, bins[p - 3 * stride]), b = Math.max(floor, bins[p - 2 * stride])
      const c = Math.max(floor, bins[p - stride])
      const median = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c))
      const gain = energy / median
      if (gain < 4 || gain <= best) continue
      const dispersion = Math.min(Math.max(a, b, c) / median, median / Math.min(a, b, c))
      if (gain < dispersion ** 3) continue
      best = gain; block = i; channel = j + 1
    }
  }
  if (best) return { at: time(block), channel, gainDb: db(best, 10), support: [time(block - 3), time(block + 2)] }
}

// The single strongest peak or rise can hide both the first of two hits
// and the second. Look for short, separated energy maxima independently of
// time-map bin boundaries. Keep the measured peak, not an invented onset.
export function briefPeaks({ bins, summary: s }, start, end) {
  const width = s.blockSamples, n = Math.floor(s.samples / width)
  if (width !== s.activitySamples || n < 7) return
  const at = sampleTime(s), stride = BASE + 2 * s.channels
  const time = i => at(i * width), gate = width * 10 ** -4.5
  const picks = []
  let first = 0, stop = n
  // Use the same exact sample times for comparison at either boundary. An
  // approximate jump may save work, but cannot admit a partial edge block.
  const lo = Math.floor((start - s.start) * s.sampleRate / width)
  const hi = Math.ceil((end - s.start) * s.sampleRate / width)
  first = Math.max(first, lo - 1); stop = Math.min(stop, hi + 1)
  while (first < stop && time(first) < start) first++
  while (stop > first && time(stop) > end) stop--
  for (let i = first + 3; i + 3 < stop; i++) {
    const p = i * stride, position = bins[p + PEAK_AT]
    const ch = position % s.channels, x = p + BASE + 2 * ch
    const energy = bins[x]
    if (energy < gate || energy <= bins[x - stride] || energy < bins[x + stride]) continue
    // A steep two-sided falloff (>=12 dB at both 40 and 60 ms) separates
    // isolated peaks from steps and from modulated but sustained energy.
    const side = Math.max(bins[x - 3 * stride], bins[x - 2 * stride], bins[x + 2 * stride], bins[x + 3 * stride])
    if (energy < 16 * side || picks.length === 8 && energy <= picks[7].energy) continue
    picks.push({ i, ch, energy, position })
    picks.sort((a, b) => b.energy - a.energy || a.i - b.i)
    if (picks.length > 8) picks.pop()
  }
  if (picks.length) return picks.sort((a, b) => a.i - b.i).map(({ i, ch, energy, position }) => ({
    at: at(Math.floor(position / s.channels)), channel: ch + 1, blockRmsDb: db(energy / width, 10),
    support: [time(i - 3), time(i + 4)],
  }))
}

/** Scan the edition's sole selected audio stream. No seeking, downmix,
 * resampling, timestamp synthesis, silence insertion or transcription. */
export async function scanWave(item, { ff, signal, maxBytes = MAX_BYTES } = {}) {
  try {
    if (signal?.aborted) fail('CANCELED')
    if (item.audioState === 'absent') fail('NO_AUDIO')
    if ((item.audioState === 'separate') !== !!item.audio || (item.audio && item.main?.meta?.hasAudio)) fail('SOURCE_MISMATCH')
    const { file, meta } = item.audio ?? item.main
    if (!meta.hasAudio || (item.audio && meta.kind !== 'audio')) fail('NO_AUDIO')
    const clock = timing(meta, item)
    const { audioClock: c, sampleRate, channels } = meta
    const report = monitor(meta, clock), pcm = accumulator(meta, clock, maxBytes)
    const verify = async () => {
      const now = await localObject(file, meta.kind, meta)
      if (now.changed !== meta.changed || now.dev !== meta.dev || now.ino !== meta.ino) fail()
      if (signal?.aborted) fail('CANCELED')
    }
    await verify()
    await runMedia(ff, ['-nostdin', '-xerror', '-copyts', '-vn', '-sn', '-dn', ...sourceArgs(file, meta),
      '-map', `0:${c.stream}`, '-map_metadata', '-1', '-map_chapters', '-1', '-filter_threads', '1', '-af', 'asettb=1/sr',
      '-stats_enc_pre', 'pipe:2', '-stats_enc_pre_fmt', 'A {n} {pts} {tb} {samp} {sn} {ptsi} {tbi}',
      '-c:a', 'pcm_f64le', '-f', 'f64le', 'pipe:1'], {
      signal, onData: pcm.onData, onReport: report.onReport, timeout: ioTime(clock.expected * channels * 8, 10 * 60_000),
      maxBytes: (clock.expected + clock.tolerance + 1_048_576) * channels * 8,
    })
    await verify()
    const { bins, width, quantum, coverage } = pcm.finish(report)
    const aligned = clock.offset !== null
    const layout = meta.channelLayout
    const summary = { aligned, axis: aligned ? 'item' : 'track', offset: clock.offset, start: clock.start,
      end: clock.tick === 1 ? clock.end : clock.at(coverage.samples), clockEnd: clock.end, timeBase: [c.num, c.den],
      stream: c.stream, firstPts: c.first, endPts: c.end, origin: [...c.origin], ...coverage, sampleRate, channels,
      ...(/^(?:flac|pcm_[suf](?:8|16|24|32|64)(?:be|le)?)$/.test(meta.audioCodec) && { independentFrames: true }),
      channelLayout: typeof layout === 'string' && /^[a-zA-Z0-9_.+() -]{1,80}$/.test(layout) ? layout : null,
      blockSamples: width, activitySamples: quantum, gateDb: { rms: -50, peak: -35 }, unit: 'dBFS', heard: false }
    const data = { summary, bins }
    Object.assign(summary, measure(data, 0, Math.ceil(summary.samples / width), summary.start, summary.end))
    if (JSON.stringify(summary).length > 1450) {
      delete summary.channelPeakDb
      delete summary.channelRmsDb
    }
    return data
  } catch (err) {
    if (err instanceof MediaError) throw err
    badAudio()
  }
}

/** Aggregate contiguous rows, not samples at a fixed stride. A partial edge
 * advertises its actual statistical support; exact cuts require a source read.
 * For an unaligned track both arguments and output are track-local seconds. */
export function waveWindow(data, start, end, limit = 16, { rises = false } = {}) {
  const s = data?.summary
  if (!s || !integer(limit) || limit < 1 || !Number.isFinite(start) || !Number.isFinite(end)) return []
  const a = Math.max(start, s.start), b = Math.min(end, s.end)
  if (!(b > a)) return []
  const n = Math.ceil(s.samples / s.blockSamples)
  const at = sampleTime(s)
  const time = i => i === n ? s.end : at(i * s.blockSamples)
  // Binary search over the actual boundary values avoids off-by-one errors
  // from subtracting an offset and multiplying by a non-integral sample time.
  function boundary(t, inclusive) {
    let lo = 0, hi = n
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (inclusive ? time(mid) <= t : time(mid) < t) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  const first = boundary(a, true) - 1, length = boundary(b, false) - first
  const count = Math.min(length, limit, 128)
  // Neighbours may cross output rows, never the approved span or a short tail.
  const completeFrom = first + (time(first) < a ? 1 : 0)
  const completeTo = Math.min(first + length - (time(first + length) > b ? 1 : 0), Math.floor(s.samples / s.blockSamples))
  return Array.from({ length: count }, (_, i) => {
    const lo = first + Math.floor(i * length / count), hi = first + Math.floor((i + 1) * length / count)
    const x = time(lo), y = time(hi), start = Math.max(x, a), end = Math.min(y, b)
    const rise = rises && s.blockSamples === s.activitySamples &&
      strongestRise(data, Math.max(lo, completeFrom + 3), Math.min(hi, completeTo - 1), time)
    return { start, end, ...(x < start || y > end ? { support: [x, y] } : {}),
      ...measure(data, lo, hi, start, end, at), ...(rise && { rise }) }
  })
}

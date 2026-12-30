import { setImmediate as yieldTurn } from 'node:timers/promises'
import { editionKey } from './edition-key.mjs'
import { binEdges, floorIndex, startingAt, frameAt, pointAt, seconds } from './clock.mjs'
import { region } from './visual.mjs'
import { refineRegion } from './atlas.mjs'
import { movementAt, movementKind } from './movement.mjs'
import { briefPeaks, waveWindow } from './wave.mjs'
import { landmarkCollector, landmarksOf } from './landmarks.mjs'
import { episodesOf } from './episodes.mjs'
import { statesOf, distinctness } from './sketch.mjs'

// Keep source geometry for measurement. Only presentation-facing vectors,
// anchors and boxes rotate. A display crop goes through the same inverse
// transform as the full-resolution image reader, including edge rounding.
function display(rotation, x, y, point = false) {
  const k = point ? 1 : 0
  return rotation === 90 ? [y, k - x] : rotation === -90 ? [k - y, x]
    : rotation ? [k - x, k - y] : [x, y]
}

function vector(rotation, e) {
  if (!rotation) return e
  const result = { ...e }
  ;[result.dx, result.dy] = display(rotation, e.dx, e.dy)
  if (e.x != null) [result.x, result.y] = display(rotation, e.x, e.y, true)
  if (e.trackDx != null) [result.trackDx, result.trackDy] = display(rotation, e.trackDx, e.trackDy)
  if (e.local) result.local = vector(rotation, e.local)
  return result
}

function selection(meta, raster, crop) {
  const { tile, cols, stride } = raster
  const { sourceBox } = region(meta, crop)
  const [x, y, w, h] = sourceBox
  const left = Math.floor(x / tile), top = Math.floor(y / tile)
  const right = Math.ceil((x + w) / tile), bottom = Math.ceil((y + h) / tile)
  const mask = new Uint8Array(stride)
  for (let row = top; row < bottom; row++) for (let col = left; col < right; col++) {
    const bit = row * cols + col
    mask[bit >> 3] |= 1 << (bit & 7)
  }
  const active = []
  for (let i = 0; i < stride; i++) if (mask[i]) active.push(i)
  function hit(bytes, offset) {
    for (const i of active) if (bytes[offset + i] & mask[i]) return true
    return false
  }
  function extent(index) {
    const offset = (index - 1) * stride
    let x0 = right, y0 = bottom, x1 = 0, y1 = 0, n = 0
    for (const byte of active) {
      let bits = raster.bits[offset + byte] & mask[byte]
      for (; bits; bits &= bits - 1) {
        const block = byte * 8 + 31 - Math.clz32(bits & -bits)
        const u = block % cols, v = Math.floor(block / cols)
        x0 = Math.min(x0, u); y0 = Math.min(y0, v)
        x1 = Math.max(x1, u + 1); y1 = Math.max(y1, v + 1)
        n++
      }
    }
    const a = display(meta.rotation, x0 * tile / meta.sourceWidth, y0 * tile / meta.sourceHeight, true)
    const b = display(meta.rotation, Math.min(1, x1 * tile / meta.sourceWidth), Math.min(1, y1 * tile / meta.sourceHeight), true)
    return { tiles: n, box: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])] }
  }
  const exact = x % tile === 0 && y % tile === 0 && (w % tile === 0 || x + w === meta.sourceWidth) &&
    (h % tile === 0 || y + h === meta.sourceHeight)
  return { sourceBox, extent, hit, exact, mask, active }
}

// Pair i compares frames i-1 and i. Descend only into intervals containing
// at least one requested tile. No minimum score, top-k or debounce here.
export function* matchingPairs(raster, hit, from, to) {
  const { stride, bits, levels } = raster
  const data = [bits, ...levels]
  function* visit(level, begin, end) {
    const length = 16 ** level
    for (let i = Math.floor(begin / length); i * length < end; i++) {
      if (!hit(data[level], i * stride)) continue
      if (!level) yield i + 1
      else yield* visit(level - 1, Math.max(begin, i * length), Math.min(end, (i + 1) * length))
    }
  }
  if (from < to) yield* visit(levels.length, from - 1, to - 1)
}

function overlaps(cues, start, end) {
  const before = (list, t) => floorIndex(list, v => v < t) + 1
  return before(cues.starts, end) - (floorIndex(cues.ends, v => v <= start) + 1) +
    before(cues.markers, end) - before(cues.markers, start)
}

const timestamp = (clock, i) => seconds(clock, pointAt(clock, i))

// Gaps in displayed evidence, not in decode coverage or in the audio track.
// Compare native ticks (earliest wins ties); walk sorted returned ordinals,
// never all the frames between them. A held frame covers its entire interval.
function longestGap(c, ordered, include) {
  let first = 0, longest = 0, gap = null
  function close(stop) {
    if (stop <= first) return
    const length = pointAt(c, stop) - pointAt(c, first)
    if (length > longest) { longest = length; gap = { first, stop } }
  }
  for (const i of ordered) {
    if (include && !include(i)) continue
    close(i)
    first = i + 1
  }
  close(c.count)
  return gap
}

// Bounded competition among measured locations, not a relevance classifier.
// Reward both temporal spread and different sources of evidence. Never let
// several measurements of the same transition take separate frame slots.
function ranked(entries, c, limit, { returned, span, preferred } = {}) {
  const unique = new Map(), all = c.end - pointAt(c, 0)
  const duration = span ? Math.min(all, (span[1] - span[0]) * c.den / c.num) : all
  for (const e of entries) {
    const start = pointAt(c, e.i)
    // Grid strength and exact tile counts have no common physical scale.
    const lane = e.kind === 'short' ? 'short' : e.kind.startsWith('chroma') ? 'color' : e.kind.endsWith('Hold') ? 'hold' : 'pair'
    let score = 0.9
    if (lane === 'short') score = 0.4 + 0.2 * e.rank / 65535
    else if (lane === 'color') score = 0.75 + Math.min(0.2, e.rank / 255)
    else if (e.kind.startsWith('luma')) score = 0.8 + Math.min(0.2, e.rank / 255)
    else if (e.kind === 'tileDeviation') score = 0.65
    // Reopening a bounded state also covers its next transition. Do not
    // rank a long steady tail above this richer point just for lasting longer.
    else if (e.kind === 'tileHold' && (e.stop === c.count || span && timestamp(c, e.stop) >= span[1])) score = 0.8
    if (!unique.has(e.i) || score > unique.get(e.i).score) unique.set(e.i, { ...e, lane, start, score, distance: 1 })
  }
  const result = [], counts = {}
  while (unique.size && result.length < limit) {
    let best, value = -1
    const last = result.at(-1)
    for (const e of unique.values()) {
      if (last) e.distance = Math.min(e.distance, Math.abs(e.start - last.start) / duration * limit)
      const weight = e.score * (0.5 + e.distance) / (1 + (counts[e.lane] ?? 0)) * (returned?.has(e.i) ? 0.25 : 1) +
        (preferred?.has(e.i) ? 2 : 0)
      if (weight > value || weight === value && e.i < best.i) { best = e; value = weight }
    }
    result.push(best)
    counts[best.lane] = (counts[best.lane] ?? 0) + 1
    unique.delete(best.i)
  }
  return result
}

// Only families sparse enough to fit the guide can trade a larger gap for
// evidence. Keep the rarer families first, never split a tie by time/order.
// Short segments already compete on diversity, not local-event frequency.
function sparseAnchors(entries, budget) {
  let rare = new Set()
  for (let n = 1; n <= budget; ++n) {
    const next = new Set(rare)
    for (const e of entries) if (e.frequency === n && e.kind !== 'short') next.add(e.i)
    if (next.size > budget) break
    rare = next
  }
  return rare
}

// Sparse default only. Compete on distinct source states (or candidate
// segments) but don't let a burst of short segments consume the whole guide.
// The complete evidence index and explicit reads are independent of this.
export function guide(item) {
  const { motion, boundaries, video, raster } = item.analysis
  const { videoStart, videoEnd, videoClock: c } = item.main.meta
  const budget = 6
  if (c.count <= budget) return Array.from({ length: c.count }, (_, i) => timestamp(c, i))
  let marks = boundaries
  if (video.changedPairs > 0 && video.changedPairs < budget) {
    marks = [0]
    if (raster) {
      const hit = (bits, offset) => {
        for (let j = 0; j < raster.stride; j++) if (bits[offset + j]) return true
        return false
      }
      for (const i of matchingPairs(raster, hit, 1, c.count)) marks.push(i)
    } else {
      for (let i = 1; i < c.count && marks.length <= video.changedPairs; i++) if (movementKind(motion, i) !== 'still') marks.push(i)
    }
  }
  const candidates = new Set(), sorted = () => [...candidates].sort((a, b) => a - b)
  const middle = (first, stop) => {
    const a = timestamp(c, first), b = timestamp(c, stop)
    candidates.add(Math.min(stop - 1, Math.max(first, frameAt(c, a + (b - a) / 2))))
  }
  // A seven-way time grid alone is always feasible. Coarser grids leave
  // one or two places for inserts. Bound the candidate pool even for a
  // video with millions of segments; only look near time anchors then.
  for (let n = budget + 1; n >= budget - 1; n--) {
    for (let j = 1; j < n; j++) candidates.add(frameAt(c, videoStart + (videoEnd - videoStart) * j / n))
  }
  if (marks.length <= 3 * budget) {
    for (let j = 0; j < marks.length; j++) middle(marks[j], marks[j + 1] ?? c.count)
  } else {
    for (const i of [...candidates].slice(0, budget)) {
      const k = floorIndex(marks, n => n <= i)
      for (let j = Math.max(0, k - 1); j <= k + 1 && j < marks.length; j++) middle(marks[j], marks[j + 1] ?? c.count)
    }
  }
  // Multiple anchors can land in one held VFR frame.
  while (candidates.size < budget) {
    const { first, stop } = longestGap(c, sorted())
    middle(first, stop)
  }
  const entries = video.changedPairs >= budget ? landmarksOf(item.analysis.landmarks) : []
  // At least half the overview must remain free of a rarity bonus. Six
  // occurrences of one weak family could otherwise displace the time grid
  // completely. They remain available to focus and can still break ties.
  const sparse = sparseAnchors(entries, Math.floor(budget / 2)), bonus = new Map()
  if (entries.length) {
    for (const e of ranked(entries, c, 24, { preferred: sparse })) {
      candidates.add(e.i)
      if (e.kind !== 'short') bonus.set(e.i, Math.round(100 * e.score))
    }
    // A time anchor can have an equally balanced choice just before it.
    // Spend only unused slots on rounding ties; never evict a candidate.
    for (const i of [...candidates].slice(0, budget)) {
      if (candidates.size >= 57) break
      if (i) candidates.add(i - 1)
    }
  }
  const pool = sorted().map(i => ({ i, segment: floorIndex(marks, n => n <= i),
    start: pointAt(c, i), end: pointAt(c, i + 1) }))
  const first = pointAt(c, 0), end = pointAt(c, c.count), duration = end - first
  // At most 33 + 24 candidates. A segment is worth more than all sparse
  // bonuses combined. Among ties minimize the largest actual display hole;
  // common events get a vote only when that hole does not grow.
  const segmentValue = 100 * budget + 1
  let prior = [{ end: first, segment: -1, value: 0, peak: 0, loss: 0, path: [] }]
  for (let k = 0; k <= budget; k++) {
    const next = []
    for (const p of k < budget ? pool : [{ start: end, segment: -1 }]) {
      let best, value = -1, peak = Infinity, loss = Infinity
      const support = bonus.get(p.i) ?? 0, reward = sparse.has(p.i) ? support : 0
      for (const q of prior) {
        const gap = p.start - q.end
        if (gap < 0 || gap > duration / (budget - 1)) continue
        const gain = q.value + (q.segment !== p.segment ? segmentValue : 0) + reward
        const longest = Math.max(gap, q.peak), cost = q.loss + (gap / duration) ** 2 - support / 2000
        if (gain > value || gain === value && (longest < peak || longest === peak && cost < loss)) {
          best = q; value = gain; peak = longest; loss = cost
        }
      }
      if (best) next.push({ ...p, value, peak, loss, path: k < budget ? [...best.path, p.i] : best.path })
    }
    prior = next
  }
  return prior[0].path.map(i => timestamp(c, i))
}

function entry(item, i, crop, area, nav) {
  const { videoClock: clock, rotation } = item.main.meta
  const start = timestamp(clock, i), end = timestamp(clock, i + 1)
  const frame = { item: item.item, start }
  const evidence = { index: i, previous: timestamp(clock, i - 1), start, end,
    ref: nav.mark(frame), areaRef: crop ? nav.mark({ ...frame, crop }) : undefined }
  return { ...evidence, ...area.extent(i), ...vector(rotation, movementAt(item.analysis.motion, i)) }
}

export async function changes(item, view, offset, nav, context) {
  const { signal } = context
  const meta = item.main.meta, c = meta.videoClock
  const { raster, motion } = item.analysis
  const span = view.span ?? [meta.videoStart, meta.videoEnd]
  const from = Math.max(1, startingAt(c, span[0])), to = startingAt(c, span[1])
  const area = selection(meta, raster, view.crop), entries = []
  const candidates = matchingPairs(raster, area.hit, offset ?? from, to)
  const first = candidates.next()
  const peaks = !!view.peaks
  const result = view.refine && (!area.exact || peaks) && !first.done
    ? await refineRegion(item, { sourceBox: area.sourceBox, from, to, peaks }, context) : undefined
  const refined = peaks ? result?.bits : result
  // A tile-aligned crop needs no second decode: the per-tile proof already
  // covers exactly the requested source pixels. Describe the basis that was
  // actually used, not the option the caller requested.
  const sampled = refined !== undefined
  const basis = sampled ? 'source-samples' : 'intersecting-tiles'
  const refinement = sampled ? '已核原件裁区采样，色度可由邻像素共享。'
    : view.refine && area.exact ? '裁区与源块对齐，按相交块逐块核对，未重读原件。'
      : view.refine ? '未重读原件：本页没有可复核的相交块候选。'
        : '相交块可含框外变化；可携 crop 加 refine:true 复核。'
  const highlights = []
  if (peaks && offset == null && result) {
    for (let j = 0; j < result.topSix.length && result.topSix[j] > 0; j += 2) {
      const i = result.topSix[j + 1], start = timestamp(c, i)
      highlights.push({ index: i, previous: timestamp(c, i - 1), start, end: timestamp(c, i + 1),
        rms: result.topSix[j], areaRef: nav.mark({ item: item.item, start, crop: view.crop }) })
    }
  }
  let work = 0, next, length = 0
  for (let pair = first; !pair.done; pair = candidates.next()) {
    const i = pair.value
    if (++work % 4096 === 0) await yieldTurn(undefined, { signal })
    if (refined && !(refined[(i - from) >> 3] & (1 << ((i - from) & 7)))) continue
    if (view.events) {
      const kind = movementKind(motion, i)
      if (!view.events.includes(kind)) {
        if (!motion.flags[i]) continue
        const event = movementAt(motion, i)
        if (!view.events.some(name => event[name] === true || name === 'cut' && event.cutCandidate)) continue
      }
    }
    if (entries.length === 24 || length > 14000) { next = i; break }
    const change = entry(item, i, view.crop, area, nav)
    length += JSON.stringify(change).length
    entries.push(change)
  }
  return { value: { item: item.item, span, sourceBox: area.sourceBox, crop: view.crop,
    tile: raster.tile, filter: view.events, entries, comparedPairs: Math.max(0, to - from),
    basis,
    ...(peaks && offset == null && { peaks: highlights, peakNote: '全查询区间内裁区原生分量差的归一均方根前六对。仅供定位，可能只是噪声；entries 仍按时间保留全部变化。' }),
    tileAligned: area.exact, ...(view.refine && { verification: refined ? 'sample-mask' : 'tile-proof' }),
    note: refinement +
      '按新帧起点，index 从 0 计，previous 是上一帧起点；box 为变化块外框。kind 和运动是全画面估计，不是语义。repeatedLayout 纹理复现，continuity 连续变化中布局和分布近似，inversion 疑似反色，impact 邻接反色或白闪，reframe 构图变化回查点；均非硬切结论。用 at 或 refs 回原件。' }, next }
}

export function shots(item, view, offset, nav) {
  const { boundaries, motion, cues } = item.analysis
  const { videoStart, videoEnd, videoClock: c } = item.main.meta
  const span = view.span ?? [videoStart, videoEnd]
  const entries = []
  let i = offset ?? Math.max(0, floorIndex(boundaries, n => timestamp(c, n) <= span[0]))
  for (; i < boundaries.length; i++) {
    const first = boundaries[i], stop = boundaries[i + 1] ?? c.count
    const start = timestamp(c, first), end = timestamp(c, stop)
    if (start >= span[1]) break
    if (end <= span[0]) continue
    if (entries.length >= 16) return { value: result(), next: i }
    const e = first ? movementAt(motion, first) : null
    const boundary = !e ? 'start' : e.reframe ? 'reframe' : e.kind === 'gradual' ? (first === e.startIndex ? 'gradual-in' : 'gradual-out') : e.kind
    const representative = timestamp(c, Math.max(first, frameAt(c, start + (end - start) / 2)))
    entries.push({ segment: i + 1, start, end, first, frames: stop - first, boundary, impact: e?.impact, confidence: e?.reframe ? undefined : e?.confidence,
      previous: first ? timestamp(c, first - 1) : undefined, representative, timedRows: overlaps(cues, start, end),
      ref: nav.mark({ item: item.item, start: representative }) })
  }
  return { value: result() }
  function result() {
    return { item: item.item, span, entries, totalSegments: boundaries.length,
      note: '按相交返回完整候选段，含转场区间。reframe 是画面分布持续变化的导航点，可查前后约 0.4 秒，并非剪辑时刻。impact 邻接反色或白闪，可能不是切镜。ref 取段中画面，previous、start 跨界核对。不是已确认镜头数。' }
  }
}

// A timeline is a zoomable summary, not a list of selected keyframes. All
// changes use the new frame's PTS. A held frame can span many bins with zero
// new events. Count it separately from change boundaries.
export function programEnd(item) {
  const sound = item.analysis?.wave?.summary
  return Math.max(item.main.meta.duration, sound?.aligned ? sound.end : 0)
}

// A track-only view starts at decoded sample zero. It has no visual, text,
// chapter or A/V synchronization claims, even for an aligned source.
export function trackView(item) {
  const { summary: s, bins } = item.analysis.wave
  return { bins, summary: { ...s, axis: 'track', origin: [s.firstPts * s.timeBase[0], s.timeBase[1]],
    aligned: false, offset: null, start: 0, end: s.samples / s.sampleRate } }
}

function omitChannels(audio) {
  for (const row of audio) {
    delete row.channelPeakDb
    delete row.channelRmsDb
    row.channelDetailsOmitted = true
  }
}

const riseNote = audio => audio?.some(w => w.rise)
  ? 'rise 为细窗 RMS 相对局部背景上升候选，at 为分析窗起点，support 含近邻，不判定人声或语义。未列不等于没有。' : ''

function withSound(value, wave, compact) {
  if (wave && value.audio?.length) {
    const peaks = briefPeaks(wave, ...value.span)
    if (peaks) {
      value.briefPeaks = peaks
      value.note += 'briefPeaks 至多八个孤立短峰，按时间列出；at 为窗内峰值样本，不是起声；blockRmsDb 为该声道细窗能量，support 为对比范围。不识别声源。'
    }
  }
  if (compact) {
    // Optional locator map. Preserve the full-precision landmarks, holes and
    // measured clocks; never mutate the analysis, discard bins or rescan.
    value.compact = true
    if (value.bins) value.bins = value.bins.map(({ start, end, displayed, returned, pairs, changed, timedRows, candidates, peak, motion, reframes }) =>
      ({ start, end, displayed, returned, pairs, changed, timedRows, candidates, peakAt: peak?.at, motionAt: motion?.at, reframes }))
    if (value.sound) {
      const { sampleRate, channels, aligned, blockSamples, offset, heard } = value.sound
      value.sound = { sampleRate, channels, aligned, blockSamples, offset, heard }
    }
    if (value.audio) value.audio = value.audio.map(({ start, end, support, silent, peakDb, peak, edge, rise, change }) =>
      ({ start, end, support, silent, peakDb, peak, edgeAt: edge?.at, riseAt: rise?.at, changeAt: change?.at }))
    value.note += 'compact 仅定位；去掉 compact 查运动和声窗细项。'
  }
  return fitTimeline(value)
}

// Return a directly reusable display crop with one neighbouring cell for
// context. The source tile or proxy cell is not an object bounding box.
function focusCrop(meta, raster, e, crop) {
  if (e.kind === 'short') return
  const native = e.kind.startsWith('tile')
  const dx = native ? raster.tile / meta.sourceWidth : 1 / 16
  const dy = native ? raster.tile / meta.sourceHeight : 1 / 9
  const cols = native ? raster.cols : 16
  const x = e.cell % cols, y = Math.floor(e.cell / cols)
  const a = display(meta.rotation, (x - 1) * dx, (y - 1) * dy, true)
  const b = display(meta.rotation, (x + 2) * dx, (y + 2) * dy, true)
  const [u, v, w, h] = crop ?? [0, 0, 1, 1]
  const left = Math.max(u, Math.min(a[0], b[0])), top = Math.max(v, Math.min(a[1], b[1]))
  const right = Math.min(u + w, Math.max(a[0], b[0])), bottom = Math.min(v + h, Math.max(a[1], b[1]))
  return [left, top, right - left, bottom - top]
}

function focusPoints(item, data, span, crop, returned) {
  const { raster, cues } = item.analysis, meta = item.main.meta, c = meta.videoClock
  return ranked(landmarksOf(data), c, 6, { returned, span }).map(e => {
    const start = Math.max(span[0], timestamp(c, e.i)), end = Math.min(span[1], timestamp(c, e.stop))
    const after = e.kind.endsWith('Hold') || e.stop === c.count ? e.stop - 1 : e.stop
    const at = e.i ? [Math.max(span[0], timestamp(c, e.i - 1)), start] : [start]
    if (after > e.i && timestamp(c, after) < span[1]) at.push(timestamp(c, after))
    if (e.kind === 'tileHold' && end < span[1] && e.stop < c.count) at.push(end)
    return { kind: e.kind, index: e.i, at, span: [start, end], crop: focusCrop(meta, raster, e, crop),
      timedRows: overlaps(cues, start, end) }
  })
}

// Subtract actual intersecting display intervals from this authorized span.
// In particular, a held VFR frame may have started outside the requested span.
// Split largest holes by the entire display time of each proposed frame, not
// just a point. Keep only six holes: smaller ones cannot win within six picks.
function unseen(meta, span, returned) {
  let a = Math.max(meta.videoStart, span[0])
  const end = Math.min(meta.videoEnd, span[1]), c = meta.videoClock
  const holes = [], fillAt = []
  function add(left, right) {
    const size = right - left
    if (size <= 0 || holes.length === 6 && holes[5].size > size) return
    const t = left + size / 2
    holes.push({ left, right, size, at: t < right ? t : left })
    holes.sort((a, b) => b.size - a.size || a.left - b.left)
    if (holes.length > 6) holes.pop()
  }
  for (const i of Uint32Array.from(returned).sort()) {
    add(a, Math.min(end, timestamp(c, i)))
    a = Math.max(a, timestamp(c, i + 1))
  }
  add(a, end)
  const first = holes[0]
  while (holes.length && fillAt.length < 6) {
    const { at, left, right } = holes.shift(), i = frameAt(c, at)
    fillAt.push(at)
    add(left, timestamp(c, i))
    add(timestamp(c, i + 1), right)
  }
  return { gap: first && { span: [first.left, first.right], at: first.at }, fillAt }
}

function coversBox(frame, box) {
  if (!frame.areaRef) return true
  if (!frame.sourceBox) return false
  const [x, y, w, h] = frame.sourceBox
  return x <= box[0] && y <= box[1] && x + w >= box[0] + box[2] && y + h >= box[1] + box[3]
}

// Audio bins and display bins can have different starts, lengths and tails.
// Join actual sample positions only to changed edges bracketing that sample.
function neighboringChanges(audio, item, span, area, hints) {
  const { motion, raster } = item.analysis, meta = item.main.meta, c = meta.videoClock
  const matches = new Map()
  const cost = m => Math.abs(m.deltaSeconds) + Number(m.measure === 'change')
  const marked = new Set(landmarksOf(hints).map(e => e.i))
  const visible = i => i >= 1 && i < c.count && timestamp(c, i) >= span[0] && timestamp(c, i) < span[1] &&
    movementKind(motion, i) !== 'still' && (!area || area.hit(raster.bits, (i - 1) * raster.stride))
  for (const win of audio) for (const measure of ['edge', 'peak', 'change']) {
    const { at: audioAt, channel } = win[measure] ?? {}
    if (!(audioAt >= meta.videoStart && audioAt < meta.videoEnd && audioAt >= span[0] && audioAt < span[1])) continue
    // Reject routine extrema of a sustained tone. Compare to that channel
    // where known; these are optional cues, not thresholds on wave evidence.
    const rms = win.channelRmsDb?.[channel - 1] ?? win.rmsDb
    if (measure === 'change' ? !(win.change.deltaDb >= 6) : rms == null ||
      (measure === 'peak' ? win.peak.db ?? win.peakDb : win.edge.stepDb) < rms + 6) continue
    const frame = frameAt(c, audioAt)
    let closest
    for (const i of [frame, frame + 1]) {
      if (!visible(i)) continue
      // If everything is changing, almost every sound will be adjacent to
      // some change. Keep an isolated edge, landmark or local score outlier,
      // not a routine extremum. A global score cannot establish crop salience.
      if (!marked.has(i) && visible(i - 1) && visible(i + 1) &&
        (area || motion.score[i] <= 1.25 * Math.min(motion.score[i - 1], motion.score[i + 1]))) continue
      const visualAt = timestamp(c, i)
      const deltaSeconds = audioAt - visualAt
      // A held VFR frame may be minutes long. Adjacency is not sufficient.
      if (Math.abs(deltaSeconds) > 0.08 || closest && Math.abs(deltaSeconds) >= Math.abs(closest.deltaSeconds)) continue
      closest = { audioAt, channel, measure, visualAt, deltaSeconds }
    }
    if (closest) {
      const old = matches.get(closest.visualAt)
      // Prefer exact sample ordinals to a block whose start merely happens
      // to line up, even if the latter would give a smaller printed delta.
      if (!old || cost(closest) < cost(old)) matches.set(closest.visualAt, closest)
    }
  }
  return [...matches.values()].sort((a, b) => Math.abs(a.deltaSeconds) - Math.abs(b.deltaSeconds)).slice(0, 6)
}

function fitTimeline(value) {
  // Leave headroom for source, version, id and host-facing text. Trim the
  // hint tail before sacrificing detail; keep every bin, source and clock.
  let size = JSON.stringify(value).length
  if (size <= 22000) return value
  for (const key of ['coincidences', 'briefPeaks', 'focus']) {
    if (!value[key]) continue
    value.hintsOmitted = true
    while (value[key].length && size > 21950) size -= JSON.stringify(value[key].pop()).length
    if (!value[key].length) delete value[key]
    if (size <= 21950) return value
  }
  if (value.audio) omitChannels(value.audio)
  if (JSON.stringify(value).length > 22000) {
    for (const bin of value.bins) if (bin.motion) {
      const { index, at, dx, dy, scope, confidence } = bin.motion
      bin.motion = { index, at, dx, dy, scope, confidence, detailsOmitted: true }
    }
  }
  return value
}

export async function timeline(item, view, signal, snapshot) {
  const meta = item.main.meta, c = meta.videoClock
  const { motion, wave, raster, cues } = item.analysis
  const n = view.bins ?? 8
  if (view.audioAxis === 'track') {
    const local = trackView(item), s = local.summary, span = view.span ?? [0, s.end]
    const audio = waveWindow(local, ...span, n, { rises: true })
    if (s.channels > 8) omitChannels(audio)
    return withSound({ item: item.item, span, audioAxis: 'track', audio,
      sound: { sampleRate: s.sampleRate, channels: s.channels, channelLayout: s.channelLayout, blockSamples: s.blockSamples, heard: false },
      note: '只含音轨，从首个解码样本开始计时；不对应画面秒数。support 为实际整窗，声道从 1 计。' + riseNote(audio) }, local, view.compact)
  }
  const span = view.span ?? [0, programEnd(item)]
  const area = view.crop && selection(meta, raster, view.crop)
  const restricted = area && (view.crop[2] < 1 || view.crop[3] < 1) ? area : undefined
  const nativeEnd = !view.span && (meta.videoEnd === span[1] ? c : meta.audioEnd === span[1] ? meta.audioClock : null)
  const bins = [], edges = binEdges(span, n, nativeEnd)
  const prior = (snapshot && ledgers.get(editionKey(snapshot)) || []).flatMap(p => p.frames ?? []).filter(f => f.item === item.item)
  const scoped = c && (restricted || span[0] > meta.videoStart || span[1] < meta.videoEnd) &&
    landmarkCollector(item.analysis, c, Math.max(0, frameAt(c, span[0])), startingAt(c, span[1]), restricted)
  // Bound main-thread work by bytes as well as pairs, even on large frames.
  const batch = scoped ? Math.max(1, Math.min(4096, Math.floor(524288 / (restricted?.active.length ?? raster.stride)))) : 4096
  let start = span[0], work = 0
  for (let b = 1; b <= n; b++) {
    const end = edges[b]
    if (end <= start) continue
    const row = { start, end, timedRows: overlaps(cues, start, end) }
    if (c) {
      const first = Math.max(1, startingAt(c, start)), to = startingAt(c, end)
      const a = Math.max(start, meta.videoStart), z = Math.min(end, meta.videoEnd)
      row.displayed = a < z ? startingAt(c, z) - frameAt(c, a) : 0
      row.returned = new Set(prior.filter(f => f.start < end && f.end > start).map(f => f.index)).size
      row.pairs = Math.max(0, to - first)
      row.changed = 0
      const kinds = {}
      let peak, strongestMotion
      for (let i = first; i < to; i++) {
        if (++work === batch) { work = 0; await yieldTurn(undefined, { signal }) }
        if (movementKind(motion, i) === 'still' || restricted && !restricted.hit(raster.bits, (i - 1) * raster.stride)) continue
        if (scoped) scoped.push(i)
        const e = movementAt(motion, i)
        row.changed++
        kinds[e.kind] = (kinds[e.kind] ?? 0) + 1
        if (e.reframe) {
          row.reframes ??= { count: 0, firstAt: timestamp(c, i) }
          row.reframes.count++
        }
        if (!peak || e.score > peak.score) peak = { index: i, score: e.score, kind: e.kind }
        if (e.kind === 'motion' && (!strongestMotion || e.confidence > strongestMotion.confidence)) {
          strongestMotion = { index: i, ...e }
        }
      }
      row.candidates = kinds
      if (peak) row.peak = { ...peak, at: timestamp(c, peak.index) }
      if (strongestMotion) {
        row.motion = { ...vector(meta.rotation, strongestMotion), at: timestamp(c, strongestMotion.index) }
        if (view.span && timestamp(c, Math.max(0, strongestMotion.trackStart - 1)) < span[0]) {
          delete row.motion.trackStart
          delete row.motion.trackDx
          delete row.motion.trackDy
          row.motion.trackOutsideSpan = true
        }
      }
    }
    bins.push(row)
    start = end
  }
  // An approved window is not permission to return out-of-window peaks,
  // activity or other measurements. An unaligned track has no item window.
  const s = wave?.summary
  const sound = !s || !view.span && s.aligned ? s : { aligned: s.aligned, axis: s.axis, offset: s.offset, sampleRate: s.sampleRate,
    channels: s.channels, channelLayout: s.channelLayout, blockSamples: s.blockSamples, unit: s.unit, heard: false }
  const audio = s?.aligned ? waveWindow(wave, ...span, n, { rises: true }) : undefined
  const result = { item: item.item, span, bins, crop: view.crop, audio, audioAxis: wave?.summary.axis,
    sound, sourceBox: area?.sourceBox,
    note: '按起止而非下标对齐，support 为实测整窗，声道从 1 计。displayed 按显示相交；returned 为此前返回的相交帧数（含任意区域/预览）；pairs 按新帧起点；changed 按相交块。运动按显示宽高归一。同现不等于因果。外轨未对齐不叠加。' + riseNote(audio) }
  if (c) {
    const box = area?.sourceBox ?? [0, 0, meta.sourceWidth, meta.sourceHeight]
    const returned = new Set(prior.filter(f => f.start < span[1] && f.end > span[0] && coversBox(f, box)).map(f => f.index))
    const hints = scoped ? scoped.finish() : item.analysis.landmarks
    const focus = focusPoints(item, hints, span, view.crop, returned)
    const { gap, fillAt } = unseen(meta, span, returned)
    const coincidences = audio && neighboringChanges(audio, item, span, restricted, hints)
    if (gap) { result.gap = gap; result.fillAt = fillAt }
    if (focus.length) result.focus = focus
    if (coincidences?.length) result.coincidences = coincidences
    if (gap) result.note += 'gap 为尚无单张图覆盖查询框（默认全幅，含预览）的最长显示缺口；fillAt 按缺口依次补点，可选作 at，沿用查询框；未自动取图。'
    if (bins.some(row => row.reframes)) result.note += 'reframes 为全幅持续变化的回查点，不计作硬切；firstAt 可查前后。'
    if (focus.length) result.note += 'focus 仅候选，可用 at、crop、clean:true 回查。tileHold/Pair 为相交块变化后暂稳/连续两变；tileDeviation 为单块持续变化时全幅网格差分短暂偏离；lumaHold/Pulse 为亮度网格估计；chroma/Pair 为色度网格突出变化/连续两变；short 为短候选段。非目标识别，未列不等于没有。'
    if (coincidences?.length) result.note += 'coincidences 仅相邻变化（≤80ms），deltaSeconds=声−画，change 取声窗起点。'
  }
  if (audio && s.channels > 8) omitChannels(audio)
  return withSound(result, s?.aligned ? wave : undefined, view.compact)
}

// Only store positions of successfully prepared tool results, not payloads,
// prompts, session IDs or model URLs. The host can still resize or discard
// them. No claim about subsequent model reception, attention or inference.
const ledgers = new WeakMap()
export const ledgerFull = snapshot => (ledgers.get(editionKey(snapshot))?.length ?? 0) >= 16384

// A small, optional set of new leads. Don't re-scan the video or count a
// text-only suggestion (or one cropped corner) as a returned whole frame.
export function explore(snapshot, item, span) {
  const meta = item.main.meta, c = meta.videoClock
  const [a, b] = span ?? [meta.videoStart, meta.videoEnd]
  const first = frameAt(c, a), stop = startingAt(c, b)
  const time = i => Math.max(a, timestamp(c, i))
  const returned = new Set(), box = [0, 0, meta.sourceWidth, meta.sourceHeight]
  for (const page of ledgers.get(editionKey(snapshot)) ?? []) for (const f of page.frames ?? []) {
    if (f.item === item.item && f.index >= first && f.index < stop && coversBox(f, box)) returned.add(f.index)
  }
  const { gap, fillAt } = unseen(meta, [a, b], returned)
  const actions = episodesOf(item, { span: [a, b], returned, limit: 24 })
  const states = span ? [] : statesOf(item.analysis.sketch, first, stop)
  const diversity = distinctness(states, returned)
  const leads = new Map()
  function offer(i, kind, score, crop) {
    if (i < first || i >= stop || returned.has(i)) return
    const prev = leads.get(i)
    if (!prev || prev.score < score) leads.set(i, { i, kind, score, crop: crop ?? prev?.crop, t: time(i) })
    else prev.crop ??= crop
  }
  for (const [k, e] of actions.entries()) {
    const weight = e.kind === 'pulse' || e.kind === 'cycle' ? 1.3 : e.kind === 'turn' ? 1.15 : 1
    offer(e.i, e.kind, weight + 1.25 * e.strength - k / 25, e.crop)
  }
  for (const s of states) {
    const novelty = s.contrast / (s.contrast + 8), transition = s.step / (s.step + 6)
    offer(s.i, 'state', 1.1 + 1.05 * novelty + 0.6 * transition)
  }
  // Only whole-scope landmarks can use the global ranking. Zoomed queries
  // use fully supported events within the window and fresh gap estimates.
  if (!span) {
    for (const e of ranked(landmarksOf(item.analysis.landmarks), c, 20, { returned })) {
      const short = e.kind === 'short'
      const weight = short ? 2.25 : 0.45 + e.score + (e.frequency <= 6 ? 0.8 : 0)
      offer(short ? Math.floor((e.i + e.stop - 1) / 2) : e.i, e.kind, weight, focusCrop(meta, item.analysis.raster, e))
    }
  }
  for (const at of fillAt) offer(frameAt(c, at), 'gap', 1.55)
  offer(first, 'start', 1.45)
  offer(stop - 1, 'end', 1.6)
  const prior = Uint32Array.from(returned).sort()
  for (const e of leads.values()) {
    const k = floorIndex(states, s => s.i <= e.i)
    if (states[k]?.flat && (states[k].i === e.i || states[k+1]?.flat)) e.score *= 0.6
    const j = floorIndex(prior, i => i < e.i)
    e.gap = Math.min(1, Math.min(j < 0 ? Infinity : e.t - time(prior[j]),
      j + 1 === prior.length ? Infinity : time(prior[j + 1]) - e.t) * (6 + prior.length) * 2 / (b - a))
  }
  const entries = [], used = new Map()
  while (leads.size && entries.length < 6) {
    let winner, best = -1
    for (const e of leads.values()) {
      const distance = Math.min(e.gap, ...entries.map(p => Math.abs(p.t - e.t) * 7 / (b - a)))
      const different = e.kind === 'state' ? diversity.weight(e.i) : 1
      const rank = e.score * different * (0.42 + 0.58 * distance) / (1 + (used.get(e.kind) ?? 0) * 0.095)
      if (rank > best) { winner = e; best = rank }
    }
    entries.push(winner)
    diversity.observe(winner.i)
    leads.delete(winner.i)
    used.set(winner.kind, (used.get(winner.kind) ?? 0) + 1)
  }
  entries.sort((x, y) => x.i - y.i)
  const paths = actions.slice(0, 8).map(e => ({ kind: e.kind, index: e.i, at: e.points.map(time), crop: e.crop }))
  // Separate the most distinct new states from temporal spread. A strong
  // change in a busy second needn't wait for another page of overall context.
  const shifts = []
  for (const s of states.sort((x, y) => y.step - x.step)) {
    if (!s.step || returned.has(s.i) || shifts.some(i => Math.abs(time(i) - time(s.i)) < (b - a) / 48)) continue
    shifts.push(s.i)
    if (shifts.length === 6) break
  }
  return { item: item.item, span: [a,b], displayed: stop - first, priorFullView: returned.size, gap,
    at: entries.map(e => e.t), reasons: entries.map(e => e.kind),
    ...(shifts.length && { shifts: shifts.sort((x,y) => x-y).map(time) }),
    details: entries.filter(e => e.crop).map(e => ({ item: item.item, at: e.t, crop: e.crop })), paths,
    note: 'at 补此前未返全幅的位置（预览也计已返），reasons 依序。paths.at 回看过程，details 可作 picks。shifts 是相邻草图差异大处的秒数，非精确切点。框为估计邻域；pulse 近似回返、cycle 疑似重复、settle 趋缓。候选非证据；可直接按任意时间、区域回查。' }
}

export function recordPage(snapshot, page, info, refs) {
  if (page.map === 'coverage') return
  const key = editionKey(snapshot)
  if (!ledgers.has(key)) ledgers.set(key, [])
  const log = ledgers.get(key)
  const segment = info.transcript ?? info.levels
  const index = info.changes ?? info.timeline ?? info.shots ?? info.explore ?? info.concordance
  const text = info.text ?? info.concordance?.text
  const fields = [...new Set([info.catalog && 'catalog', ...(text ?? []).map(r => r.field),
    info.frames?.length && (page.chosen.includes('cover') ? 'cover' : 'frames'), page.audio, page.map, info.explore && 'explore'].filter(Boolean))]
  log.push({ page: log.length + 1, fields, requested: page.chosen, attachments: refs?.length ?? 0,
    ...(info.frames && { preview: !!page.view.preview, frames: info.frames.map(({ item, start, end, index, sourceBox, ref, areaRef, image, cell, box }) =>
      ({ item, start, end, index, sourceBox, ref, areaRef, image, cell, box })) }),
    ...(text && { rows: text.length, textRefs: text.slice(0, 8).map(r => r.ref), moreRefs: text.length > 8 }),
    ...(info.concordance?.at && { at: info.concordance.at }),
    ...(index && { item: index.item, span: index.span, crop: index.crop, entries: index.entries?.length, basis: index.basis,
       first: index.entries?.[0]?.start, last: index.entries?.at(-1)?.start, more: !!info.cursor,
       ...(index.peaks && { peakIndices: index.peaks.map(p => p.index) }) }),
    ...(segment && { item: segment.item, span: [segment.start, segment.end], heard: false,
      ...(page.view.audioChannel != null && { audioChannel: page.view.audioChannel }) }),
    ...(page.view.compact && { compact: true }), ...(page.view.audioAxis && { audioAxis: page.view.audioAxis }) })
}

const FULL = 1, PREVIEW = 2, CROP = 4

// Gaps in the candidate sequence, not just wall time. Walk only delivered
// ordinals: a long clip can have millions of boundaries but very few reads.
// Choose a whole run by count, then display ticks; chronological on ties.
function segmentCoverage(c, marks, delivered, ordered, hdr) {
  const total = marks.length, point = k => pointAt(c, marks[k] ?? c.count)
  let last = -1, full = -1, withAny = 0, withFull = 0, first = 0, count = 0
  function close(k) {
    const start = full + 1, n = k - start
    if (n > count || n === count && n > 0 && point(k) - point(start) > point(first + count) - point(first)) {
      first = start
      count = n
    }
    full = k
  }
  for (const i of ordered) {
    const k = floorIndex(marks, n => n <= i)
    if (k !== last) { last = k; withAny++ }
    if (k !== full && (delivered.get(i) & FULL)) { close(k); withFull++ }
  }
  close(total)
  const result = { total, withAny, withFull }
  if (!count) return result
  const span = [seconds(c, point(first)), seconds(c, point(first + count))]
  result.run = { first: first + 1, count, span }
  if (!hdr) {
    // One page, stratified by candidate ordinal, not length. Use the same
    // center as shots, including the actual PTS of a held VFR frame.
    const n = Math.min(count, 6)
    result.run.at = Array.from({ length: n }, (_, i) => {
      const k = first + Math.floor((i + 0.5) * count / n), start = seconds(c, point(k)), end = seconds(c, point(k + 1))
      return timestamp(c, Math.max(marks[k], Math.min((marks[k + 1] ?? c.count) - 1, frameAt(c, start + (end - start) / 2))))
    })
  }
  return result
}

function visualCoverage(p, delivered) {
  const frames = p.analysis?.video?.decoded, returned = delivered.size
  let fullNonPreview = 0, cropped = 0, preview = 0
  for (const flags of delivered.values()) {
    if (flags & FULL) fullNonPreview++
    if (flags & CROP) cropped++
    if (flags & PREVIEW) preview++
  }
  const result = { returned, fullNonPreview, cropped, preview, unreturned: (frames ?? 1) - returned }
  if (p.kind !== 'video') return result
  const c = p.main.meta.videoClock, ordered = Uint32Array.from(delivered.keys()).sort()
  function describe(gap) {
    if (!gap) return null
    const { first, stop } = gap
    return { span: [timestamp(c, first), timestamp(c, stop)], first, frames: stop - first }
  }
  result.longestUnreturned = describe(longestGap(c, ordered))
  result.longestWithoutFull = fullNonPreview === returned ? result.longestUnreturned
    : describe(longestGap(c, ordered, i => delivered.get(i) & FULL))
  const marks = p.analysis.boundaries
  if (marks?.length) result.segments = segmentCoverage(c, marks, delivered, ordered, p.main.meta.hdr)
  if (p.main.meta.hdr) result.framesUnavailable = 'unsupported-hdr'
  return result
}

export function coverage(snapshot, offset = 0, until) {
  const log = ledgers.get(editionKey(snapshot)) ?? []
  until ??= log.length
  const pages = log.slice(offset, Math.min(until, offset + 6))
  const items = snapshot.items.slice(offset * 2, offset * 2 + 12)
  // Limit scratch space to the returned ordinals of the current item page.
  // Page-only continuations need not even revisit the ledger prefix.
  const delivered = new Map(items.map(p => [p.item, new Map()]))
  for (let n = 0; items.length && n < until; n++) {
    const page = log[n]
    for (const f of page.frames ?? []) {
      const d = delivered.get(f.item)
      if (!d) continue
      const flags = (page.preview ? PREVIEW : 0) | (f.areaRef ? CROP : 0)
      d.set(f.index, (d.get(f.index) ?? 0) | (flags || FULL))
    }
  }
  const acquired = items.map(p => ({ item: p.item, kind: p.kind, frames: p.analysis?.video?.decoded, pairs: p.analysis?.video?.pairs,
    samples: p.analysis?.wave?.summary.samples, aligned: p.analysis?.wave?.summary.aligned,
    ...(p.kind !== 'audio' && visualCoverage(p, delivered.get(p.item))) }))
  const missing = snapshot.missing ?? []
  // Preserve a complete first-page gap list when it fits, even at the
  // expense of fewer evidence pages. Do not repeat a large list on every
  // continuation. The catalog always paginates the entire list independently.
  const value = { acquired, missing, pages, toolResults: until,
    modelReceipt: 'unknown', interpretation: 'unknown', nativeAudio: false, nativeVideo: false,
    note: 'frames/pairs 为程序扫描，非模型已收。只记本版成功生成的证据页，不含本清单；文字仅列前八个引用。returned 按帧去重，含预览和裁框；preview、cropped、fullNonPreview 可重叠。longestUnreturned / longestWithoutFull 分别为未返回任何画面 / 未返回全幅非预览的最长显示缺口，null 表示无。按 items:[原序]、span 和 frames:all 回查。' }
  if (acquired.some(p => p.segments)) value.note += 'segments 按 shots 候选段计，withAny / withFull 仅有过一帧以上任意图 / 全幅非预览图。run 为缺全幅非预览图的最长连续段串（按段数，first 从 1 计）；at 可补查至多六段。'
  if (missing.length > 64 && (offset || JSON.stringify(missing).length > 16000)) {
    value.missing = offset ? [] : missing.slice(0, 64)
    value.missingTotal = missing.length
    value.moreMissing = 'catalog'
  }
  // Leave room for the version, cursor and envelope under the 24k limit.
  // Advance both pagination streams together, including on a shorter page.
  let count = 6
  while (count > 1 && JSON.stringify(value).length > 22000) {
    pages.splice(--count)
    acquired.splice(count * 2)
  }
  if (JSON.stringify(value).length > 22000) {
    value.missing = []
    value.missingTotal = missing.length
    value.moreMissing = 'catalog'
  }
  const next = offset + count
  return { value, next: next < until || next * 2 < snapshot.items.length ? next : undefined, until }
}

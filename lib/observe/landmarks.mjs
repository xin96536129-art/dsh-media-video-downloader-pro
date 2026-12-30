// Navigation only. No pixels, captions, model calls, or source reads here.
// Distinct lanes keep a strong transition from evicting a small local change.
import { floorIndex, pointAt } from './clock.mjs'
import { movementSpot } from './movement.mjs'

const kinds = ['tileHold', 'tilePair', 'lumaHold', 'lumaPulse', 'short', 'chroma', 'chromaPair', 'tileDeviation']
const lanes = [0, 1, 2, 2, 3, 4, 4, 1], width = 5, words = 4, bins = 51
// Distinct from storage lanes. Pool shapes observed through the same sensor:
// a lone pulse among repeated holds is not a rare source of evidence.
const families = [0, 0, 1, 1, 2, 3, 3, 4]
const capacity = bins * width * 2 * words // 8,160 bytes, at most 8 KiB per video
const pop = new Uint8Array(256)
for (let i = 1; i < 256; i++) pop[i] = pop[i >> 1] + (i & 1)

// First subsequent changed pair on one source tile, or the end of the
// requested frame range. Skip only complete, proven-empty 16-way subtrees.
function nextChange(raster, cell, first, stop) {
  const { stride, bits, levels } = raster
  const byte = cell >> 3, flag = 1 << (cell & 7)
  for (let j = first - 1; j < stop - 1;) {
    let skip = 1
    for (let k = 0; k < levels.length; k++) {
      const length = skip * 16
      if (j % length || j + length > stop - 1 || (levels[k][j / length * stride + byte] & flag)) break
      skip = length
    }
    if (skip === 1 && bits[j * stride + byte] & flag) return j + 1
    j += skip
  }
  return stop
}

// Pair i changes frame i-1 into i. A quiet tile after one edge is evidence
// about that tile only. Two successive edges do NOT prove return to baseline.
function tileEdges(raster, i, from, to, area, add) {
  if (i + 1 >= to) return
  const { bits, stride, cols, rows } = raster
  const offset = (i - 1) * stride, active = area?.active
  const length = active ? active.length : stride
  // One location can show at most 3×3 tiles. Do not offer an arbitrary
  // top-left corner of widespread flicker as the place to inspect.
  const limit = Math.max(1, Math.min(9, cols * rows / 2))
  let held = 0, paired = 0, holdCell, pairCell
  for (let k = 0; k < length; k++) {
    const j = active ? active[k] : k, p = offset + j
    let b = bits[p]
    if (!b) continue
    if (active) b &= area.mask[j]
    if (i > from + 1) b &= ~bits[p - stride]
    if (!b) continue
    if (i > from + 2) b &= ~bits[p - stride * 2]
    if (i + 2 < to) b &= ~bits[p + stride * 2]
    if (!b) continue
    const a = b & ~bits[p + stride]
    if (a) {
      holdCell ??= j * 8 + 31 - Math.clz32(a & -a)
      held += pop[a]
    }
    const d = b & bits[p + stride] & (i + 3 < to ? ~bits[p + 3 * stride] : 255)
    if (d) {
      pairCell ??= j * 8 + 31 - Math.clz32(d & -d)
      paired += pop[d]
    }
    if (held > limit && paired > limit) return
  }
  if (held && held <= limit) add(0, holdCell, 0, held)
  if (paired && paired <= limit) add(1, pairCell, i + 1, paired)
}

// A recurring blink can keep one tile permanently active. Only localize a
// break in its proxy score if every contributing pair has that one tile in
// common and NO other active tile. Equal scores do not imply equal pixels.
function deviation({ bits, stride }, score, i, from, to, add) {
  if (i < from + 3 || i + 1 >= to) return
  const base = score[i - 1], value = score[i]
  if (!base || !value || value === base || score[i - 2] !== base) return
  const stop = i + (score[i + 1] === value ? 2 : 1)
  if (stop >= to || score[stop] !== base) return
  let cell = -1
  for (let edge = i - 2; edge <= stop; edge++) {
    let found = -1
    for (let j = 0; j < stride; j++) {
      const byte = bits[(edge - 1) * stride + j]
      if (!byte) continue
      if (found !== -1 || byte & (byte - 1)) return
      found = j * 8 + 31 - Math.clz32(byte)
    }
    if (found < 0 || cell >= 0 && cell !== found) return
    cell = found
  }
  add(7, cell, stop, 1)
}

// Accept the already scanned pairs in order. Restricted timeline views use
// the same collector on their OWN input, not an out-of-scope global top list.
export function landmarkCollector(out, clock, from = 0, to = clock.count, area) {
  const { raster, motion, boundaries } = out
  const data = new Uint32Array(capacity), counts = new Uint32Array(5)
  const origin = pointAt(clock, from), length = pointAt(clock, to) - origin
  let edge = floorIndex(boundaries, b => b <= from) + 1, i, bucket
  const segments = 2 + floorIndex(boundaries, b => b < to) - edge
  function add(kind, cell, stop, rank) {
    counts[families[kind]]++ // before clipping: a whole burst may fit one bin
    bucket ??= Math.min(bins - 1, Math.floor((pointAt(clock, i) - origin) * bins / length))
    let at = (bucket * width + lanes[kind]) * 2 * words
    // A break in a background score and two isolated native tile edges are
    // different evidence. Keep one of each if they compete for the same two
    // slots, otherwise keep the best two. No extra per-frame storage.
    if (lanes[kind] === 1 && data[at + 3] && data[at + 2] >>> 24 !== kind) {
      at += words
      if (data[at + 2] >>> 24 === kind && data[at + 3] >= rank) return
    } else if (lanes[kind] === 1 && data[at + words + 3] && data[at + words + 2] >>> 24 !== kind) {
      if (data[at + 3] >= rank) return
    } else if (rank > data[at + 3]) data.copyWithin(at + words, at, at + words)
    else if (rank > data[at + words + 3]) at += words
    else return
    data[at] = i
    data[at + 1] = stop
    data[at + 2] = (kind << 24) | cell
    data[at + 3] = rank
  }
  function short(stop) {
    // A clipped window is not an edit. A real source end needs no next
    // frame, and a title at the real source start needs no previous frame.
    if (!(stop < to || stop === to && to === clock.count)) return
    const duration = pointAt(clock, stop) - pointAt(clock, i)
    // Dense, equally short shots remain in shots but are not outliers.
    if (duration * 7 <= length && duration * segments < length) {
      add(4, 0, stop, Math.max(1, Math.round(65535 * (1 - duration / length))))
    }
  }
  if (!area && from === 0 && boundaries.length > 1) {
    i = 0
    short(boundaries[1])
  }
  function push(index) {
    if (index <= from || index >= to) return
    i = index; bucket = undefined
    tileEdges(raster, i, from, to, area, add)
    // The four-frame proxy is not a measurement of an arbitrary crop.
    if (area) return
    deviation(raster, motion.score, i, from, to, add)
    if (i >= from + 2 && i + 1 < to && motion.spot?.[i]) {
      const s = movementSpot(motion, i)
      if (s?.persistent || s?.pulse) add(s.pulse ? 3 : 2, s.cell, i + (s.pulse ? 1 : 2), s.strength)
    }
    // Looking for a new outlier in the UV proxy, not asserting chromatic
    // stability. A missing word does not prove unchanged native samples.
    const uv = motion.chroma, cell = uv?.[i] & 255
    if (cell && i + 1 < to && (i === from + 1 || (uv[i - 1] & 255) !== cell)) {
      const paired = (uv[i + 1] & 255) === cell
      if (!paired || i + 2 === to || (uv[i + 2] & 255) !== cell) {
        add(paired ? 6 : 5, cell - 1, i + 1, uv[i] >>> 8)
      }
    }
    while (edge < boundaries.length && boundaries[edge] < i) edge++
    if (boundaries[edge] === i) short(boundaries[edge + 1] ?? clock.count)
  }
  function finish() {
    let n = 0
    for (let j = 0; j < data.length; j += words) {
      if (!data[j + 3]) continue
      if (!data[j + 1]) data[j + 1] = nextChange(raster, data[j + 2], data[j] + 1, to)
      // Ranks occupy the low 16 bits. Only the guide needs the saturated
      // frequency, not another permanent index or a second frame scan.
      const family = families[data[j + 2] >>> 24]
      data[j + 3] |= Math.min(65535, counts[family]) << 16
      if (n !== j) data.copyWithin(n, j, j + words)
      n += words
    }
    return n ? data.slice(0, n) : undefined
  }
  return { push, finish }
}

// Join audio only inside authorized item-axis timelines. An overview of
// frames must not become an implicit request to transmit audio locations.
export function buildLandmarks(out, videoClock, _audioOffset) {
  if (!videoClock || !out.raster || videoClock.count < 3) return
  const collector = landmarkCollector(out, videoClock)
  for (let i = 1; i < videoClock.count; i++) collector.push(i)
  return collector.finish()
}

export function landmarksOf(data) {
  const entries = []
  if (data) for (let j = 0; j < data.length; j += words) {
    entries.push({ i: data[j], stop: data[j + 1], kind: kinds[data[j + 2] >>> 24],
      cell: data[j + 2] & 0xffffff, rank: data[j + 3] & 65535, frequency: data[j + 3] >>> 16 })
  }
  return entries
}

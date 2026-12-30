// Sparse invitations to compare original frames, not edits, object identities
// or a replacement for the all-pairs index. Ordinals include both endpoints.
import { pointAt, seconds } from './clock.mjs'

const labels = ['move', 'turn', 'cycle', 'settle', 'change', 'gradual', 'pulse', 'pulse', 'pulse', 'settle', 'settle', 'cycle']
const bins = 64, words = 8, cells = 16 * 9
export const episodeBytes = bins * labels.length * 2 * words * 4
// Temporary slot table, two saved proxy planes and per-cell counters. No
// pixel samples, histograms or outstanding phase state leave the worker.
export const episodeScratch = 256 * 1024

const similar = (a, b) => Math.min(a, b) >= 0.8 * Math.max(a, b)
const weight = x => x / (x + 18)
const atCell = (u, v) => u >= 0 && u < 1 && v >= 0 && v < 1 ? Math.floor(u * 16) + 16 * Math.floor(v * 9) : -1

// Reuse ALL cell errors before the single strongest spot is selected. A
// background loader can win that contest on *every* frame. Look instead for
// a rise above each cell's own recent floor, then verify its recovery against
// the actual pre-change patch. Two large absolute steps don't imply A-B-A.
function localChannel(channels, offer, elapsed) {
  const plane = new Float32Array(96 * 54 * channels)
  const onset = new Uint32Array(cells), height = new Float32Array(cells), last = new Float32Array(cells)
  const penultimate = new Float32Array(cells), rise = new Uint8Array(cells), support = new Uint32Array(cells)
  const earlier = new Uint32Array(cells), prior = new Uint32Array(cells), priorHeight = new Float32Array(cells)
  const floor = channels === 1 ? 3 : 1.5
  function patch(c, image, save) {
    const start = ((c >> 4) * 96 + (c & 15)) * 6 * channels
    let sum = 0
    for (let row = start; row < start + 576 * channels; row += 96 * channels) {
      for (let p = row; p < row + 6 * channels; ++p) {
        if (save) plane[p] = image[p]
        else sum += Math.abs(plane[p] - image[p])
      }
    }
    return sum / (36 * channels)
  }
  return (i, a, b, errors) => {
    let rising = 0, active = 0, total = 0
    for (let c = 0; c < cells; ++c) {
      const value = errors[c], base = last[c]
      total += value
      if (value >= floor) active++
      // A new detail may share the same 6x6 cell with a larger periodic
      // change. Accept smaller excursions only off a consistent baseline.
      rise[c] = value < floor ? 0 : value > base * 2.5 ? 1
        : Math.abs(penultimate[c] - base) < 0.1 * base && value > base + Math.max(floor, 0.25 * base) ? 2 : 0
      if (rise[c]) rising++
    }
    // A pan followed by an immediate reversal restores *many* patches. Do
    // not let incidental contrast at one of them displace the measured turn.
    const minimum = active >= cells / 2 ? 2 * total / cells : floor
    for (let c = 0; c < cells; ++c) {
      const step = errors[c], before = last[c], j = onset[c]
      penultimate[c] = before
      last[c] = step
      if (j) {
        const age = elapsed(j, i), size = height[c]
        if (age > 0.6 || i - j > 64) onset[c] = 0
        else if (step >= size * 0.4) {
          onset[c] = 0
          const residual = patch(c, b, false)
          if (residual <= Math.min(step, size) * 0.35) {
            // Repeated *local* returns, not a claim that entire frames loop.
            const p = prior[c], q = earlier[c]
            const same = p && elapsed(p, j) <= 4 && similar(priorHeight[c], size)
            const alternating = same && j === p + 2
            // A pulse at the very beginning has no prior noise estimate. A
            // continuing ABAB flicker should not fill the shortlist either.
            if (!alternating) offer(6 + channels, j - 1, j, i,
              (j === 1 ? 0.2 : 0.8) + 0.19 * weight(size - residual), c, j, i - 1, support[c])
            if (same && q && similar(elapsed(q, p), elapsed(p, j))) {
              offer(11, q - 1, p, i, (alternating ? 0.32 : 0.9) + 0.1 * weight(size), c, q, j, Math.max(0, q - 3))
              if (alternating) { earlier[c] = prior[c] = 0; continue }
            }
            earlier[c] = same ? p : 0; prior[c] = j; priorHeight[c] = size
            continue
          }
        } else {
          // One low-activity tail of at least 120 ms, not just a duplicate.
          if (age >= 0.12 && elapsed(j, i - 1) < 0.12 && patch(c, b, false) > size * 0.6) {
            offer(8 + channels, j - 1, j, i, 0.49 + 0.24 * weight(size), c, j, j, support[c])
          }
          continue
        }
      }
      // Do not localize an arbitrary corner of a widespread transition.
      const repeat = prior[c] && i === prior[c] + 2 && similar(priorHeight[c], step)
      if (rising <= 24 && step >= minimum && (rise[c] || repeat)) {
        support[c] = Math.max(0, i - (rise[c] === 1 ? 2 : 3))
        onset[c] = i; height[c] = step; patch(c, a, true)
      }
    }
  }
}

// Five successive extrema must describe two comparable excursions on the
// same connected displacement path. Similar energy or a single reversal is
// not sufficient. Test *both* extrema and both PTS periods, not frame gaps.
function excursions(offer, elapsed) {
  const recent = []
  return (i, x, y, reset, supportEnd = i) => {
    if (reset) recent.length = 0
    recent.push({ i, x, y, supportStart: reset ? i : i - 1 })
    if (recent.length > 5) recent.shift()
    if (recent.length < 5) return
    const [a, b, c, d, e] = recent
    const distance = (p, q) => Math.hypot(p.x - q.x, p.y - q.y)
    const span = distance(a, b)
    if (span < 2 || Math.max(distance(a, c), distance(b, d), distance(c, e)) > span * 0.22 ||
      !similar(elapsed(a.i, c.i), elapsed(c.i, e.i))) return
    offer(2, a.i, c.i, e.i, 0.9 + 0.1 * weight(span), -1, b.i, d.i, a.supportStart, supportEnd)
  }
}

export function createEpisodeIndex(clock) {
  const { count, num, den } = clock
  const ticks = i => pointAt(clock, i), start = ticks(0), duration = clock.end - start
  const elapsed = (first, last) => (ticks(last) - ticks(first)) * num / den
  const slots = new Uint32Array(episodeBytes / 4)
  // Two per sensor per PTS bucket. A brief UV signal never competes for the
  // same storage slot as a high-contrast moving target or the final still.
  function offer(lane, first, i, last, strength, cell = -1, left = i, right = i, from = first, through = last) {
    const bucket = Math.min(bins - 1, Math.floor((ticks(i) - start) * bins / duration))
    const packed = (Math.round(65535 * strength) << 16 | (cell + 1) << 8 | lane) >>> 0
    let p = (bucket * labels.length + lane) * 2 * words
    if (slots[p + 1] === i) {
      if ((slots[p] >>> 16) >= (packed >>> 16)) return
    } else if ((slots[p] >>> 16) < (packed >>> 16)) slots.copyWithin(p + words, p, p + words)
    else if ((slots[p + words] >>> 16) < (packed >>> 16)) p += words
    else return
    slots[p] = packed; slots[p + 1] = i; slots[p + 2] = first; slots[p + 3] = last
    slots[p + 4] = left; slots[p + 5] = right; slots[p + 6] = from; slots[p + 7] = through
  }

  const luma = localChannel(1, offer, elapsed), color = localChannel(2, offer, elapsed)
  let observed = 0, edges = 0
  function onCells(i, a, b, y, oldUV, uv, chroma) {
    if (i !== observed++) throw new RangeError('Non-contiguous episode input')
    if (!i) return
    luma(i, a, b, y)
    if (oldUV && uv) color(i, oldUV, uv, chroma)
  }

  const extremum = excursions(offer, elapsed)
  let run, quiet, prev, movingAt, dx = 0, dy = 0
  function close() {
    if (!run) return
    const { first, last, lane, total, peak } = run
    if (last - first > 1) {
      // Choose process evidence by accumulated displacement/change, not the
      // strongest single edge or the time midpoint of a long held frame.
      let left = first + 1, i = left, right = left
      for (let j = first + 1; j < last; ++j) {
        const mass = integral[j - first - 1] + total * 1e-9 // stable ties on constant-speed paths
        if (mass < total * 0.25) left = j + 1
        if (mass < total * 0.5) i = j + 1
        if (mass < total * 0.75) right = j + 1
      }
      i = Math.min(last - 1, i)
      offer(lane, first, i, last, lane === 4 ? 0.2 + 0.16 * weight(total) : 0.57 + 0.22 * weight(total),
        nearby[i - first - 1], left, right)
      quiet = { first, i, last, floor: Math.min(2, peak * 0.35), cell: nearby[last - first - 1] }
    }
    run = undefined
  }
  const integral = new Float64Array(128), nearby = new Int16Array(128)
  function edge(i, e) {
    if (i !== ++edges) throw new RangeError('Non-contiguous episode edges')
    const moving = e.kind === 'motion', wasMoving = prev?.kind === 'motion'
    // A doubled-rate encode can have NO adjacent motion vectors. Only
    // bridge exact source duplicates on a global path, never two nearby
    // local anchors. Keep all real ordinals and the first arrival at a turn.
    if (wasMoving && prev.scope === 'global' && e.kind === 'still' && i - movingAt <= 8 && elapsed(movingAt, i) < 0.12) return
    const linked = moving && wasMoving && (prev.trackStart === e.trackStart ||
      i > movingAt + 1 && prev.scope === 'global' && e.scope === 'global' && elapsed(movingAt, i) < 0.12)
    const lane = moving ? 0 : e.kind === 'gradual' ? 5 : e.kind === 'change' && e.score >= (run?.lane === 4 ? 1 : 2) ? 4 : -1
    if (e.kind === 'flash' && e.flashIndex === i - 1) offer(6, i - 2, i - 1, i, 0.75 + 0.07 * weight(e.score))
    if (wasMoving && !linked) extremum(movingAt, dx, dy, false, i)
    if (moving && !linked) { dx = dy = 0; extremum(i - 1, 0, 0, true) }
    if (linked) {
      const x = prev.dx * 96, y = prev.dy * 54, u = e.dx * 96, v = e.dy * 54
      const size = Math.hypot(x, y) * Math.hypot(u, v)
      if (size >= 0.16 && (x * u + y * v) <= 0.25 * size && Math.min(prev.confidence, e.confidence) >= 0.4) {
        extremum(movingAt, dx, dy, false, i)
        offer(1, movingAt - 1, movingAt, i, 0.72 + 0.13 * Math.min(prev.confidence, e.confidence),
          e.scope === 'local' ? atCell(e.x, e.y) : -1)
      }
    }
    if (moving) { dx += e.dx * 96; dy += e.dy * 54; movingAt = i }
    if (run && (lane !== run.lane || moving && !linked || i - run.first > integral.length || elapsed(run.first, i) > 2)) close()
    if (quiet) {
      if (e.kind !== 'still' && !(e.kind === 'change' && e.score < quiet.floor)) quiet = undefined
      else if (elapsed(quiet.last, i) >= 0.12) {
        offer(3, quiet.first, quiet.last, i, 0.78, quiet.cell, quiet.i, quiet.last)
        quiet = undefined
      }
    }
    if (lane !== -1) {
      run ??= { first: i - 1, lane, total: 0, peak: 0 }
      if (run.last < i - 1) {
        integral.fill(run.total, run.last - run.first, i - run.first - 1)
        nearby.fill(-1, run.last - run.first, i - run.first - 1)
      }
      run.last = i; run.peak = Math.max(run.peak, e.score)
      run.total += moving ? Math.hypot(e.dx * 96, e.dy * 54, ((e.scale ?? 1) - 1) * 48) : e.score
      integral[i - run.first - 1] = run.total
      nearby[i - run.first - 1] = e.scope === 'local' ? atCell(e.x + e.dx, e.y + e.dy) : -1
    }
    prev = e
  }
  function finish() {
    if (observed !== count || edges !== count - 1) throw new RangeError('Incomplete episode input')
    if (prev?.kind === 'motion') extremum(movingAt, dx, dy, false, count - 1)
    close()
    let n = 0
    for (let p = 0; p < slots.length; p += words) if (slots[p]) {
      if (n !== p) slots.copyWithin(n, p, p + words)
      n += words
    }
    return n ? slots.slice(0, n) : undefined
  }
  return { onCells, edge, finish }
}

function cropAt(cell, rotation) {
  const x = cell % 16, y = cell >> 4
  const u = Math.max(0, x - 1) / 16, v = Math.max(0, y - 1) / 9
  const r = Math.min(16, x + 2) / 16, b = Math.min(9, y + 2) / 9
  return rotation === 90 ? [v, 1 - r, b - v, r - u] : rotation === -90 ? [1 - b, u, b - v, r - u]
    : rotation ? [1 - r, 1 - b, r - u, b - v] : [u, v, r - u, b - v]
}

// Internal, whole-picture queries only. Keep complete support inside the
// approved window, including comparison flanks. Never truncate a cross-window
// event into a purported new onset. Do not mutate the immutable edition.
export function episodesOf(item, { span, returned, limit = 12 } = {}) {
  const data = item.analysis?.episodes, rows = []
  if (!data || !Number.isInteger(limit) || limit <= 0) return rows
  const { videoClock: c, rotation } = item.main.meta
  const time = i => seconds(c, pointAt(c, i))
  const [lo, hi] = span ?? [time(0), time(c.count)]
  const pool = new Map()
  for (let p = 0; p < data.length; p += words) {
    if (!(time(data[p + 6]) >= lo && time(data[p + 7] + 1) <= hi)) continue
    const i = data[p + 1], cell = (data[p] >>> 8 & 255) - 1, kind = labels[data[p] & 255]
    const score = data[p] >>> 16, old = pool.get(i)
    if (!old || old.score < score) pool.set(i, { p, kind, cell, score, time: time(i), distance: 1 })
  }
  const used = new Map(), spots = new Map(), budget = Math.min(64, limit)
  while (pool.size && rows.length < budget) {
    let best, value = -1
    const lastTime = rows.length ? time(rows.at(-1).i) : undefined
    for (const [i, e] of pool) {
      if (lastTime != null) e.distance = Math.min(e.distance, Math.abs(e.time - lastTime) * budget / (hi - lo))
      const reuse = e.cell < 0 ? 0 : spots.get(e.cell) ?? 0
      const rank = e.score * (0.65 + 0.35 * e.distance) * (returned?.has(i) ? 0.1 : 1) /
        (1 + (e.cell < 0 ? 0.5 : 0.1) * (used.get(e.kind) ?? 0) + reuse)
      if (rank > value || rank === value && i < best) { best = i; value = rank }
    }
    const { p, kind, cell, score } = pool.get(best)
    pool.delete(best)
    used.set(kind, (used.get(kind) ?? 0) + 1)
    if (cell >= 0) spots.set(cell, (spots.get(cell) ?? 0) + 1)
    const first = data[p + 2], last = data[p + 3]
    const points = [...new Set([first, data[p + 4], best, data[p + 5], last])].sort((a, b) => a - b)
    rows.push({ i: best, first, last, points, kind, strength: Math.round(score * 1000 / 65535) / 1000,
      ...(cell >= 0 && { crop: cropAt(cell, rotation) }) })
  }
  return rows
}

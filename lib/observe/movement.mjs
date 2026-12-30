// Edges are indexed by their *destination* display ordinal. Coordinates refer
// to the unrotated source, but matching is only on the shared 96x54 luma image.
// Nothing here establishes object identity, camera motion or an editorial cut.
const W = 96, H = 54, N = W * H
const STILL = 0, CHANGE = 1, MOTION = 2, CUT = 3, GRADUAL = 4, FLASH = 5
const names = ['still', 'change', 'motion', 'cut', 'gradual', 'flash']
const LOCAL = 1, ALSO_CUT = 2, REPEATED_LAYOUT = 4, CONTINUITY = 8, INVERSION = 16, REFRAME = 32, IMPACT = 64
const LIMITED = 1, ALIGNED = 2, RETURN = 3 // relation between successive edges
const CELLS = 16 * 9, HELD = 1 << 30, PULSE = 1 << 31
const COLOR_JUMP = 16
const unit = v => Math.max(0, Math.min(1, v))
const round = v => Math.round(v * 100000) / 100000 || 0
const byte = v => Math.round(unit(v) * 255)

// One changed feature per 16x18 region. Prefer corners in the previous image:
// a newly uncovered flat area is not a trackable patch. Measure temporal
// derivatives everywhere, including static borders and subtitle areas.
function measure(old, a, b, points, gains, offsets) {
  let energy = 0, dot = 0, peak = 0, active = 0, spread = 0
  let total = 0, squares = 0, signed = 0, product = 0, positive = 0, negative = 0
  for (let top = 0; top < H; top += 18) {
    for (let left = 0; left < W; left += 16) {
      let best = 0, anchor = -1, changed = 0
      let sum = 0, square = 0, shift = 0, power = 0, cross = 0
      for (let y = top; y < top + 18; y++) {
        for (let x = left, p = y * W + x; x < left + 16; x++, p++) {
          const v = a[p], d = b[p] - v, diff = Math.abs(d)
          sum += v; square += v * v; shift += d
          power += d * d; cross += v * d
          dot += (v - old[p]) * d
          if (!diff) continue
          changed++
          if (diff > peak) peak = diff
          if (diff >= 8) active++
          if (diff < 4 || !x || !y || x === W - 1 || y === H - 1) continue
          const gx = Math.max(Math.abs(v - a[p - 1]), Math.abs(v - a[p + 1]))
          const gy = Math.max(Math.abs(v - a[p - W]), Math.abs(v - a[p + W]))
          const strength = diff * (gx + gy + 2 * Math.min(gx, gy))
          if (gx + gy >= 12 && strength > best) {
            best = strength
            anchor = Math.max(4, Math.min(H - 5, y)) * W + Math.max(4, Math.min(W - 5, x))
          }
        }
      }
      total += sum; squares += square; signed += shift; energy += power; product += cross
      // Local, mean-free correlation: a shared letterbox or one static logo
      // must not by itself explain a large change. Require texture on BOTH
      // sides and >= 75% variance explained by a gain/offset (or inversion).
      const area = 16 * 18, va = square - sum * sum / area
      const ad = cross - sum * shift / area, vb = va + 2 * ad + power - shift * shift / area
      const cov = va + ad
      if (Math.min(va, vb) > area * 100) {
        const explained = cov * cov / (va * vb)
        if (explained >= 0.75) {
          const n = positive + negative
          gains[n] = cov / va
          offsets[n] = (shift + sum * (1 - gains[n])) / area
          if (cov > 0) positive++
          else negative++
        }
      }
      if (changed >= 48) spread++
      points[(top / 18) * 6 + left / 16] = anchor
    }
  }
  // A nearly uniform luminance offset on a textured picture is weak evidence
  // of a cut. Don't use this exemption for a succession of flat colour cards.
  const va = squares - total * total / N, ad = product - total * signed / N
  const vb = va + 2 * ad + energy - signed * signed / N
  const exposure = va > N * 100 && signed * signed > 0.98 * N * energy
  const votes = Math.max(positive, negative)
  // A few conflicting tiles should not bias the exposure fit, nor should the
  // fit erase a persistent edit inside them. Also allow grain over a fixed base.
  const shared = votes >= 12 || (votes >= 6 && va > N * 100 && vb > N * 100 && (va + ad) ** 2 > 0.68 * va * vb)
  let gain = 1, offset = 0
  if (shared && peak) {
    const n = positive + negative
    gain = gains.subarray(0, n).sort()[n >> 1]
    offset = offsets.subarray(0, n).sort()[n >> 1]
  }
  const white = va > N * 100 && vb < N * 9 && total + signed > 225 * N
  return { energy, dot, peak, active: active / N, spread: spread / points.length, exposure,
    shared, gain, offset, white }
}

// One 6x6 luma tile per cell. All frames including repeats rotate through the
// same two scratch arrays. This is a relative priority, never a coverage mask.
function tileError(a, b, cell, gain, offset) {
  const start = (cell >> 4) * 6 * W + (cell & 15) * 6
  let sum = 0
  for (let row = start; row < start + 6 * W; row += W) {
    for (let p = row; p < row + 6; p++) sum += Math.abs(b[p] - (gain * a[p] + offset))
  }
  return sum / 36
}

function locate(a, b, m, cells, sorted) {
  if (!m.peak) { cells.fill(0); return }
  let best = 0
  for (let c = 0; c < CELLS; c++) {
    cells[c] = tileError(a, b, c, m.gain, m.offset)
    if (cells[c] > cells[best]) best = c
  }
  sorted.set(cells)
  const median = sorted.sort()[CELLS >> 1]
  m.relit = m.shared && cells[best] < 1
  const strength = Math.min(255, Math.round(cells[best] - median))
  // A cut or moving texture can produce the highest raw difference anywhere.
  // Reserve flags for outliers on a mostly quiet (possibly relit) background.
  m.localized = cells[best] >= Math.max(5, 2.5 * median) && sorted[CELLS * 3 / 4] < cells[best] * 0.5
  if (m.localized && strength >= 3) m.spot = (best + 1) | (strength << 8)
}

// For A B | C D the edge belongs to C. At D we can fill in the right-hand
// support and directly verify B -> D. No duplicated endpoints or fake evidence.
const support = (side, edge) => 1 + Math.round(126 * unit(1 - side / edge))
function spots(data, i, old, gray, prev, m, left, right) {
  const { spot, kind } = data
  if (m.spot) {
    const c = (m.spot & 255) - 1
    spot[i] = m.spot | (i > 1 ? support(left[c], right[c]) << 16 : 0)
  }
  const w = spot[i - 1]
  if (!w) return
  const c = (w & 255) - 1, before = (w >>> 16) & 127, after = support(right[c], left[c])
  let flag = 0
  if (kind[i - 1] !== MOTION && kind[i] !== MOTION && (!before || before >= 96)) {
    if (after >= 96 && before) flag = HELD
    else if (after <= 45 && tileError(old, gray, c, prev.gain * m.gain, prev.offset * m.gain + m.offset) <= left[c] * 0.2) flag = PULSE
  }
  spot[i - 1] = w | (after << 23) | flag
}

// A zero word and older analyses without this optional field mean no hint.
// Returned cells are source-oriented; the presentation layer owns rotation.
export function movementSpot(data, i) {
  const word = data.spot?.[i]
  if (!word) return
  const before = (word >>> 16) & 127, after = (word >>> 23) & 127
  return { cell: (word & 255) - 1, strength: (word >>> 8) & 255,
    ...(before && { before: (before - 1) / 126 }), ...(after && { after: (after - 1) / 126 }),
    persistent: !!(word & HELD), pulse: !!(word & PULSE) }
}

// 7x7 SAD. Partial sums can only increase. Keep ties for the ambiguity test.
function cost(a, b, anchor, offset, limit) {
  let total = 0
  for (let i = anchor - 3 * W - 3; i <= anchor + 3 * W; i += W) {
    const j = i + offset
    for (let x = 0; x < 7; x++) total += Math.abs(a[i + x] - b[j + x])
    if (total > limit) break
  }
  return total
}

// Repeated small patterns can have several equally good patch matches. Use
// wider context only to break close ties. A periodic *whole* image can still
// be ambiguous; keep the shortest tied shift with low confidence in that case.
function context(a, b, x, y, dx, dy) {
  let total = 0, count = 0
  for (let v = y - 12; v <= y + 12; v += 3) {
    if (v < 0 || v >= H || v + dy < 0 || v + dy >= H) continue
    for (let u = x - 12; u <= x + 12; u += 3) {
      if (u < 0 || u >= W || u + dx < 0 || u + dx >= W) continue
      total += Math.abs(a[v * W + u] - b[(v + dy) * W + u + dx])
      count++
    }
  }
  return total / count
}

// Fit a small residual shift using one-sided gradients. Keep only improvements
// over the integer match. An ill-conditioned patch cannot constrain both axes.
function refine(a, b, anchor, offset, best) {
  let dx = 0, dy = 0
  for (let sx = -1; sx <= 1; sx += 2) {
    for (let sy = -1; sy <= 1; sy += 2) {
      let xx = 0, xy = 0, yy = 0, xt = 0, yt = 0
      for (let row = anchor - 3 * W; row <= anchor + 3 * W; row += W) {
        for (let i = row - 3; i <= row + 3; i++) {
          const v = a[i], x = a[i - sx] - v, y = a[i - sy * W] - v, t = b[i + offset] - v
          xx += x * x; xy += x * y; yy += y * y; xt += x * t; yt += y * t
        }
      }
      const det = xx * yy - xy * xy
      if (det <= 0.001 * xx * yy) continue
      const u = (xt * yy - yt * xy) / det, v = (yt * xx - xt * xy) / det
      if (u < -0.05 || v < -0.05 || u > 0.8 || v > 0.8) continue
      let residual = 0
      for (let row = anchor - 3 * W; row <= anchor + 3 * W; row += W) {
        for (let i = row - 3; i <= row + 3; i++) {
          residual += Math.abs(a[i] - b[i + offset] + u * (a[i - sx] - a[i]) + v * (a[i - sy * W] - a[i]))
        }
      }
      if (residual < best) {
        best = residual
        dx = sx * u; dy = sy * v
      }
    }
  }
  return { dx, dy, best }
}

function match(a, b, anchor) {
  const x = anchor % W, y = Math.floor(anchor / W), zero = cost(a, b, anchor, 0, Infinity)
  if (zero < 28) return
  let dx = 0, dy = 0, best = zero, next = zero * 2
  for (let v = Math.max(-8, 3 - y); v <= Math.min(8, H - 4 - y); v++) {
    for (let u = Math.max(-12, 3 - x); u <= Math.min(12, W - 4 - x); u++) {
      if (!u && !v) continue
      const c = cost(a, b, anchor, v * W + u, next)
      if (c < best || (c === best && u * u + v * v < dx * dx + dy * dy)) {
        next = best; best = c; dx = u; dy = v
      } else if (c < next) next = c
    }
  }
  if (best < zero * 0.5 && next <= best + zero * 0.1) {
    const limit = best + zero * 0.1
    let first = Infinity, second = Infinity
    for (let v = Math.max(-8, 3 - y); v <= Math.min(8, H - 4 - y); v++) {
      for (let u = Math.max(-12, 3 - x); u <= Math.min(12, W - 4 - x); u++) {
        const c = cost(a, b, anchor, v * W + u, limit)
        if (c > limit) continue
        const wide = c + 32 * context(a, b, x, y, u, v)
        if (wide < first || (wide === first && u * u + v * v < dx * dx + dy * dy)) {
          second = first; first = wide; best = c; dx = u; dy = v
        } else if (wide < second) second = wide
      }
    }
    next = best + second - first
  }
  const tie = next <= best + 1
  if (best > 0) {
    const r = refine(a, b, anchor, dy * W + dx, best)
    best = r.best; dx += r.dx; dy += r.dy
  }
  const gain = 1 - best / zero
  if (gain < 0.46 || best > 49 * 21 || dx * dx + dy * dy < 0.005) return
  const distinct = unit((next - best) / (1 + 0.35 * zero))
  const weight = gain * (tie && distinct < 0.15 ? 0.24 : 0.5 + 0.5 * distinct)
  return { x: x + 0.5, y: y + 0.5, dx, dy, weight }
}

const agrees = (a, b) => (a.dx - b.dx) ** 2 + (a.dy - b.dy) ** 2 <= 0.65 ** 2

// Weighted consensus, not a global centroid of arbitrary opposing movements.
function mode(matches) {
  let leader, support = 0
  for (const m of matches) {
    let n = 0
    for (const p of matches) if (agrees(m, p)) n += p.weight
    if (n > support) { support = n; leader = m }
  }
  if (!leader) return
  let x = 0, y = 0, dx = 0, dy = 0, n = 0, minX = W, minY = H, maxX = 0, maxY = 0
  for (const p of matches) {
    if (!agrees(leader, p)) continue
    n++
    x += p.x * p.weight; y += p.y * p.weight
    dx += p.dx * p.weight; dy += p.dy * p.weight
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y)
  }
  const global = n >= 4 && n * 2 >= matches.length && maxX - minX >= 32 && maxY - minY >= 15
  const confidence = support / n * (global ? 0.7 + 0.3 * n / matches.length : Math.min(0.9, 0.6 + n * 0.1))
  return { x: x / support / W, y: y / support / H, dx: dx / support / W, dy: dy / support / H, global, confidence }
}

// A tiny uniform target can be trackable at its centre even if all selected
// corners are ambiguous against static surroundings. Independently search
// back from the predicted destination; reject ties and poor round trips.
function reciprocal(a, b, x, y) {
  x = Math.round(x); y = Math.round(y)
  if (x < 4 || x >= W - 4 || y < 4 || y >= H - 4) return
  const m = match(a, b, y * W + x)
  if (!m || m.weight < 0.6) return
  const u = Math.round(x + m.dx), v = Math.round(y + m.dy)
  if (u < 4 || u >= W - 4 || v < 4 || v >= H - 4) return
  const r = match(b, a, v * W + u)
  if (!r || r.weight < 0.6 || Math.hypot(r.dx + m.dx, r.dy + m.dy) > 0.5) return
  return { x: m.x / W, y: m.y / H, dx: m.dx / W, dy: m.dy / H, confidence: Math.min(m.weight, r.weight) * 0.75 }
}

// Small foreground against a static textured background: whole patches often
// match the stationary background better than the moving detail. Instead ask
// whether a single displacement explains both the lost AND gained pixels.
// Compare at most 128 changed samples, never use this to declare a pair still.
function sparse(a, b, metrics) {
  if (metrics.peak < 20 || metrics.active > 0.14 || metrics.active < 4 / N) return
  const floor = Math.max(8, metrics.peak * 0.12), points = []
  let sum = 0, signed = 0, x = 0, y = 0, minX = W, minY = H, maxX = 0, maxY = 0
  const step = Math.ceil(metrics.active * N / 128)
  let seen = 0
  for (let p = 0; p < N; p++) {
    const d = b[p] - a[p]
    if (Math.abs(d) < floor || seen++ % step) continue
    const u = p % W, v = Math.floor(p / W)
    minX = Math.min(minX, u); maxX = Math.max(maxX, u)
    minY = Math.min(minY, v); maxY = Math.max(maxY, v)
    if (maxX - minX > W / 2 || maxY - minY > H * 2 / 3) return
    points.push(p); sum += Math.abs(d); signed += d; x += u; y += v
  }
  if (points.length < 4 || Math.abs(signed) > sum * 0.6) return
  let dx = 0, dy = 0, best = 0.16 * sum, ties = 0
  for (let v = -8; v <= 8; v++) {
    for (let u = -12; u <= 12; u++) {
      if (!u && !v) continue
      const offset = v * W + u
      let lost = 0, gained = 0, residual = 0
      for (const p of points) {
        const col = p % W
        const f = col + u >= 0 && col + u < W && p + offset >= 0 && p + offset < N ? Math.abs(a[p] - b[p + offset]) : 255
        const r = col - u >= 0 && col - u < W && p - offset >= 0 && p - offset < N ? Math.abs(b[p] - a[p - offset]) : 255
        residual += Math.min(f, r)
        if (residual > best) break
        if (f <= r) lost++
        if (r <= f) gained++
      }
      if (residual > best || Math.min(lost, gained) < points.length * 0.15) continue
      if (residual < best) ties = 0
      else {
        ties++
        if (u * u + v * v >= dx * dx + dy * dy) continue
      }
      best = residual; dx = u; dy = v
    }
  }
  if ((!dx && !dy) || ties > 32) {
    if (maxX - minX <= 12 && maxY - minY <= 12) return reciprocal(a, b, x / points.length, y / points.length)
    return
  }
  return { dx: dx / W, dy: dy / H, confidence: (ties ? 0.57 : 0.78) * (1 - best / sum),
    x: unit((x / points.length + 0.5 - dx / 2) / W), y: unit((y / points.length + 0.5 - dy / 2) / H) }
}

// Independently check a proposed global warp on a dense grid, not just the
// patches that voted for it. Only compare overlapping pixels. A scale must
// explain more than translating the centre alone, across multiple quadrants.
function verifyWarp(a, b, dx, dy, scale) {
  let raw = 0, moved = 0, shifted = 0, count = 0, changed = 0, supported = 0
  const gains = [0, 0, 0, 0]
  const tx = Math.round(dx), ty = Math.round(dy)
  for (let y = 1; y < H; y += 2) {
    const v = (y + 0.5 - H / 2 - dy) / scale + H / 2 - 0.5
    if (v < 0 || v >= H - 1 || y - ty < 0 || y - ty >= H) continue
    const j = Math.floor(v), fy = v - j
    for (let x = 1; x < W; x += 2) {
      const u = (x + 0.5 - W / 2 - dx) / scale + W / 2 - 0.5
      if (u < 0 || u >= W - 1 || x - tx < 0 || x - tx >= W) continue
      const i = Math.floor(u), fx = u - i, p = j * W + i, q = y * W + x
      const estimate = (a[p] * (1 - fx) + a[p + 1] * fx) * (1 - fy) +
        (a[p + W] * (1 - fx) + a[p + W + 1] * fx) * fy
      const before = Math.abs(a[q] - b[q]), after = Math.abs(estimate - b[q])
      if (before >= 8) { changed++; if (after <= before * 0.5) supported++ }
      raw += before; moved += after; shifted += Math.abs(a[q - ty * W - tx] - b[q])
      gains[(y < H / 2 ? 0 : 2) + (x < W / 2 ? 0 : 1)] += before - 1.5 * after
      count++
    }
  }
  if (count < N / 10 || raw < count * 3 || moved > raw * 0.55 || supported * 2 < changed ||
      (scale !== 1 && moved > shifted * 0.7) || gains.filter(g => g > 0).length < 3) return 0
  return 1 - moved / raw
}

// Trigger only on an otherwise unexplained cut candidate. Probe the outer
// displacement ring (up to one third of each axis) on an 8x6 overlap lattice,
// then verify the winner on distributed textured patches and the dense grid.
function wideShift(a, b, points, delta) {
  let textured = 0
  for (const p of points) if (p >= 0) textured++
  if (textured < 4) return
  let dx = 0, dy = 0, best = Math.min(22, delta * 0.55) * 48
  for (let v = -18; v <= 18; v++) {
    const sy = Math.floor((H - Math.abs(v)) / 6)
    for (let u = -32; u <= 32; u++) {
      if (Math.abs(v) <= 8 && Math.abs(u) <= 12) continue
      const sx = Math.floor((W - Math.abs(u)) / 8), offset = v * W + u
      const x = Math.max(0, -u) + (sx >> 1), y = Math.max(0, -v) + (sy >> 1)
      let sum = 0
      for (let j = 0, p = y * W + x; j < 6 && sum < best; j++, p += sy * W) {
        for (let i = p; i < p + sx * 8; i += sx) sum += Math.abs(a[i] - b[i + offset])
      }
      if (sum < best) { best = sum; dx = u; dy = v }
    }
  }
  if (!dx && !dy) return
  const votes = [], offset = dy * W + dx
  let eligible = 0
  for (const p of points) {
    if (p < 0) continue
    const x = p % W, y = Math.floor(p / W)
    if (x + dx < 3 || x + dx >= W - 3 || y + dy < 3 || y + dy >= H - 3) continue
    eligible++
    const base = cost(a, b, p, 0, Infinity)
    if (base < 49 * 4) continue
    const fit = refine(a, b, p, offset, cost(a, b, p, offset, Infinity))
    if (fit.best < base * 0.55) votes.push({ x, y, dx: dx + fit.dx, dy: dy + fit.dy, weight: 1 - fit.best / base })
  }
  if (votes.length < 4 || votes.length * 2 < eligible) return
  const proposal = mode(votes)
  if (!proposal?.global) return
  const gain = verifyWarp(a, b, proposal.dx * W, proposal.dy * H, 1)
  if (gain) return { ...proposal, confidence: Math.min(proposal.confidence, gain) }
}

// Fit d(p) = translation + k * (p - imageCentre). Pair hypotheses tolerate a
// moving foreground; refit only spatially dispersed inliers. This is a 2-D
// expansion/contraction cue, not evidence of what caused it.
function expansion(a, b, matches) {
  const error = (p, k, u, v) => (p.dx - u - k * p.x) ** 2 + (p.dy - v - k * p.y) ** 2
  let best = 0, slope, u, v
  for (let i = 0; i < matches.length; i++) {
    const p = matches[i]
    for (let j = 0; j < i; j++) {
      const q = matches[j], x = q.x - p.x, y = q.y - p.y, d = x * x + y * y
      if (d < 20 * 20) continue
      const k = (x * (q.dx - p.dx) + y * (q.dy - p.dy)) / d
      if (Math.abs(k) < 0.012 || Math.abs(k) > 0.2) continue
      const tx = p.dx - k * p.x, ty = p.dy - k * p.y
      let n = 0
      for (const m of matches) if (error(m, k, tx, ty) <= 0.75 ** 2) n++
      if (n > best) { best = n; slope = k; u = tx; v = ty }
    }
  }
  if (best < 5 || best < matches.length * 0.6) return
  let x = 0, y = 0, dx = 0, dy = 0, total = 0, dot = 0, norm = 0
  let left = W, right = 0, top = H, bottom = 0
  for (const p of matches) {
    if (error(p, slope, u, v) > 0.75 ** 2) continue
    left = Math.min(left, p.x); right = Math.max(right, p.x)
    top = Math.min(top, p.y); bottom = Math.max(bottom, p.y)
    total += p.weight
    x += p.x * p.weight; y += p.y * p.weight
    dx += p.dx * p.weight; dy += p.dy * p.weight
    dot += (p.x * p.dx + p.y * p.dy) * p.weight
    norm += (p.x * p.x + p.y * p.y) * p.weight
  }
  if (right - left < W * 0.4 || bottom - top < H * 0.35) return
  const k = (dot - (x * dx + y * dy) / total) / (norm - (x * x + y * y) / total)
  if (Math.abs(k) < 0.012 || Math.abs(k) > 0.2) return
  const cx = (dx - k * x) / total + k * W / 2, cy = (dy - k * y) / total + k * H / 2
  const gain = verifyWarp(a, b, cx, cy, 1 + k)
  if (gain) return { dx: cx / W, dy: cy / H, global: true, scale: 1 + k, confidence: gain * best / matches.length }
}

function analyze(data, i, a, b, points, metrics) {
  const { active, spread, exposure, delta, color, coverage } = metrics
  const jump = (!exposure && delta >= 17 && active >= 0.4 && spread >= 0.5) || (color >= COLOR_JUMP && coverage >= 0.55)
  if (exposure && !jump) { data.kind[i] = CHANGE; return }
  // Only skip patch search if a large photometric jump already explains
  // every luma tile. Keep its original cut evidence until temporal review.
  if (jump && metrics.relit && delta >= 17) return cut(data, i, delta, color)
  const matches = []
  for (const anchor of points) {
    if (anchor < 0) continue
    const m = match(a, b, anchor)
    if (m) matches.push(m)
  }
  let consensus = mode(matches)
  if (jump && consensus?.global && !verifyWarp(a, b, consensus.dx * W, consensus.dy * H, 1)) consensus = undefined
  const dispersed = matches.length >= 5 && matches.some(m => !agrees(matches[0], m))
  const model = (dispersed && expansion(a, b, matches)) ||
    (jump && delta >= 12 && !consensus?.global && wideShift(a, b, points, delta))
  let main = model || consensus
  if (!main?.global) main = jump ? undefined : consensus?.confidence >= 0.55 ? consensus : sparse(a, b, metrics)
  if (main) {
    data.kind[i] = MOTION
    data.dx[i] = main.dx; data.dy[i] = main.dy
    data.confidence[i] = byte(main.confidence)
    if (model) {
      if (model.scale) data.scale[i] = model.scale
      return
    }
    const local = main.global ? mode(matches.filter(m => !agrees(m, { dx: main.dx * W, dy: main.dy * H }))) : main
    if (local && local.confidence >= 0.3) {
      data.x[i] = local.x; data.y[i] = local.y
      if (!main.global) data.flags[i] = LOCAL
      else {
        data.localDx[i] = local.dx; data.localDy[i] = local.dy
        data.localConfidence[i] = byte(local.confidence)
      }
    }
  } else if (jump) cut(data, i, delta, color)
  else data.kind[i] = CHANGE
}

function cut(data, i, delta, color) {
  data.kind[i] = CUT
  data.confidence[i] = byte(0.5 + 0.45 * unit(Math.max(delta, color) / 80))
}

// Compare consecutive temporal derivatives. A return needs a direct two-edge
// check; equal unsigned differences alone cannot establish A -> B -> A.
function relation(prev, m, colorBack) {
  const energy = prev.energy + m.energy, hues = prev.color + m.color
  if ((Math.min(prev.peak, m.peak) >= 12 || hues >= 4) && energy + 2 * m.dot <= energy * 0.025 &&
      (hues < 0.4 || colorBack <= hues * 0.08)) return RETURN
  const ratio = (a, b) => Math.min(a, b) / Math.max(a, b)
  if (Math.min(prev.delta, m.delta) >= 0.45 && Math.min(prev.spread, m.spread) >= 0.5 &&
      ratio(prev.delta, m.delta) > 0.38 && m.dot > 0.72 * Math.sqrt(prev.energy * m.energy)) return ALIGNED
  if (Math.min(prev.coverage, m.coverage) >= 0.55 && Math.min(prev.color, m.color) >= 0.7 &&
      Math.max(prev.delta, m.delta) < 2 && ratio(prev.color, m.color) > 0.55) {
    if (colorBack >= 0.9 * hues) return ALIGNED
    if (colorBack === undefined && Math.max(prev.color, m.color) < 13) return LIMITED
  }
  return 0
}

// Identical luma can conceal unrelated colour layouts. When both jumps are
// strong in chroma, require the direct two-step L1 distance to approach a
// triangle bound (near reversal or continuation), not just similar magnitudes.
function coherentColor(a, b, back) {
  const step = Math.min(a, b)
  if (step < COLOR_JUMP) return true
  if (back === undefined) return false
  return Math.min(Math.abs(back - Math.abs(a - b)), Math.abs(back - a - b)) <= 0.2 * step
}

// Equal luma plus A -> B -> A chroma distances could hide unrelated layouts.
// Check every available proxy sample: a fixed subsample can alias fine stripes.
// A sparse colour cue has its own word (1+cell, strength), independent of luma.
function tint(uv, previous, sorted, data, index, errors) {
  let u = 0, v = 0, energy = 0, active = 0, peak = 0, cell = 0
  for (let c = 0; c < CELLS; c++) {
    const start = ((c >> 4) * W + (c & 15)) * 12
    let sum = 0
    for (let row = start; row < start + 12 * W; row += 2 * W) {
      for (let p = row; p < row + 12; p += 2) {
        const du = uv[p] - previous[p], dv = uv[p + 1] - previous[p + 1]
        sum += Math.abs(du) + Math.abs(dv)
        u += du; v += dv; energy += du * du + dv * dv
      }
    }
    sorted[c] = sum / 72
    if (sum > 0) active++
    if (sorted[c] > peak) { peak = sorted[c]; cell = c }
  }
  if (errors) errors.set(sorted)
  const median = sorted.sort()[CELLS >> 1]
  // Keep a lone non-zero cell even below one code value. Distributed noise
  // needs a marked local outlier, not merely the largest positive sample.
  if (active === 1 || (peak >= Math.max(1, 3 * median) && sorted[CELLS * 3 / 4] < 0.5 * peak)) {
    data.chroma ??= new Uint16Array(data.kind.length)
    data.chroma[index] = (cell + 1) | (Math.max(1, Math.round(peak - median)) << 8)
  }
  return u * u + v * v >= 0.94 * N * energy
}

const EVEN = 1, PATCH = 2, BACK = 4, WEAK = 8, WHITE = 16, BREAK = 32, RESTART = 64

// Look for actual returns in the same changed cells, not just similar frame
// scores. Composition puts B and D in the same photometric coordinates.
function returning(old, gray, prev, m, left, right) {
  let common = 0, restored = 0
  for (let c = 0; c < CELLS; c++) {
    const step = Math.min(left[c] * Math.abs(m.gain), right[c])
    if (step < 7) continue
    common++
    if (tileError(old, gray, c, prev.gain * m.gain, prev.offset * m.gain + m.offset) <= step * 0.25) restored++
  }
  return restored > 0 && restored * 2 >= common
}

// A strobe may hold either phase across duplicates or quiet noisy frames.
// Require three nearby compatible steps, never suppress an isolated insert.
// A repeated tint does not disprove an actual persistent layout change.
function effects(data, hints) {
  const { kind, flags, confidence, spot, score } = data
  let last = 0, penultimate = 0, n = 0, returns = 0
  function demote(j) {
    if (spot[j] & HELD) return
    if (hints[j] & PATCH && (returns * 2 < n - 1 || !((hints[j] | hints[j + 1]) & BACK))) return
    kind[j] = CHANGE; confidence[j] = 0; flags[j] = REPEATED_LAYOUT
  }
  for (let i = 1; i < kind.length; i++) {
    if (hints[i] & WEAK && i > 1 && i + 1 < kind.length &&
        Math.max(score[i - 1], score[i + 1]) < score[i] * 0.15) {
      kind[i] = CUT; confidence[i] = byte(0.4)
    }
    if (kind[i] === STILL || kind[i] === CHANGE && score[i] < 2) continue
    if (!(hints[i] & (EVEN | PATCH))) { n = 0; continue }
    if (!n || i - last > 4 || hints[i] & RESTART) { n = 0; returns = 0 }
    if (n && hints[i] & BACK) returns++
    n++
    if (n === 3) { demote(penultimate); demote(last) }
    if (n >= 3) demote(i)
    penultimate = last; last = i
  }
}

function transitions(data, links, hints) {
  const { kind, start, end, score, confidence, flags } = data
  let lastWhite = -1, previousWhite = -1, count = 0
  for (let i = 2; i < kind.length; i++) {
    if (links[i] === RETURN) {
      // An alternating run has independent boundaries; don't collapse it into
      // overlapping flashes or impose a refractory interval after a hard cut.
      if (links[i - 1] || links[i + 1]) continue
      for (const j of [i - 1, i]) {
        if (kind[j] === CUT) flags[j] = ALSO_CUT
        kind[j] = FLASH; start[j] = i - 1; confidence[j] = byte(0.9)
      }
      // An isolated white insert is ambiguous. Only repeated clipped frames
      // returning to the unchanged textured surround weaken both cut edges.
      if (hints[i - 1] & WHITE) {
        count = i - lastWhite <= 32 ? count + 1 : 1
        if (count === 3) {
          flags[previousWhite - 1] = flags[previousWhite] = 0
          flags[lastWhite - 1] = flags[lastWhite] = 0
        }
        if (count >= 3) flags[i - 1] = flags[i] = 0
        previousWhite = lastWhite; lastWhite = i
      } else count = 0
    } else if (links[i] === ALIGNED || links[i] === LIMITED) {
      count = 0
      const first = i - 1, evidence = links[i]
      let strength = score[first] + score[i]
      while (links[i + 1] === evidence) strength += score[++i]
      // At least three consistent steps. Don't overwrite either edge of
      // an adjacent flash or an unchanged pair in the middle of a ramp.
      if (i - first < 2 || strength < 12 || kind[first] === FLASH) continue
      for (let j = first; j <= i; j++) {
        kind[j] = GRADUAL; start[j] = first; end[j] = i
        confidence[j] = byte(evidence === LIMITED ? 0.35 : Math.min(0.9, 0.55 + 0.04 * (i - first)))
      }
    } else if (kind[i] !== STILL && !(kind[i] === CHANGE && score[i] < 2) && links[i + 1] !== RETURN) count = 0
  }
}

// For A -> B -> C, look for measured support at the same location in B.
// Nearby anchors alone are not enough: one target can stop as another starts.
// Test both gained and uncovered samples so a uniform object can turn around.
function connected(a, b, c, data, i) {
  const { dx, dy } = data
  const u = Math.round(dx[i - 1] * W), v = Math.round(dy[i - 1] * H)
  const s = Math.round(dx[i] * W), t = Math.round(dy[i] * H)
  if (!(u || v) || !(s || t)) return true // not resolved on the integer grid
  const x = Math.floor(data.x[i] * W), y0 = Math.floor(data.y[i] * H)
  const left = Math.max(0, u, -s, x - 16), right = Math.min(W + Math.min(0, u, -s), x + 17)
  const top = Math.max(0, v, -t, y0 - 16), bottom = Math.min(H + Math.min(0, v, -t), y0 + 17)
  const inStep = v * W + u, outStep = t * W + s
  let support = 0
  for (let y = top; y < bottom; y++) {
    for (let p = y * W + left; p < y * W + right; p++) {
      const prev = p - inStep, next = p + outStep
      const incoming = Math.max(Math.abs(b[p] - a[p]), Math.abs(b[prev] - a[prev]))
      if (incoming < 8 || Math.abs(b[p] - a[prev]) > incoming * 0.3) continue
      const outgoing = Math.max(Math.abs(c[p] - b[p]), Math.abs(c[next] - b[next]))
      if (outgoing >= 8 && Math.abs(b[p] - c[next]) <= outgoing * 0.3 && ++support >= 2) return true
    }
  }
  return false
}

// Only link adjacent motion edges with the same scope, nearby anchors and
// common support. This is a displacement path, not an object identity.
function paths(data, hints) {
  const { kind, flags, x, y, dx, dy, start, trackDx, trackDy } = data
  let tx = 0, ty = 0
  for (let i = 1; i < kind.length; i++) {
    if (kind[i] !== MOTION) continue
    const p = i - 1
    const join = kind[p] === MOTION && flags[p] === flags[i] && !(hints[i] & BREAK) && (!(flags[i] & LOCAL) ||
      Math.hypot((x[i] - x[p] - dx[p]) * W, (y[i] - y[p] - dy[p]) * H) <= 16)
    start[i] = join ? start[p] : i
    tx = dx[i] + (join ? tx : 0); ty = dy[i] + (join ? ty : 0)
    trackDx[i] = tx; trackDy[i] = ty
  }
}

// Additional evidence, never a mask on the native scan or the motion grid.
// Only discount paired, nearly black margins in the distribution estimate.
// A dark subject, subtitles, etc. can still make the estimate conservative.
const BINS = 16 + 14 * 14
const hue = v => Math.max(0, Math.min(13, (v - 72) >> 3))
function distribution(hist, gray, uv) {
  function dark(start, step, n) {
    for (let k = 0, p = start; k < n; k++, p += step) {
      if (gray[p] > 20 || uv && (Math.abs(uv[p * 2] - 128) > 5 || Math.abs(uv[p * 2 + 1] - 128) > 5)) return false
    }
    return true
  }
  let y = 0, x = 0
  while (y < 21 && dark(y * W, 1, W) && dark(N - W - y * W, 1, W)) y++
  while (x < 38 && dark(x, W, H) && dark(W - 1 - x, W, H)) x++
  if (x < 2 || x === 38) x = 0
  if (y < 2 || y === 21) y = 0
  const area = (W - 2 * x) * (H - 2 * y)
  hist.fill(0)
  for (let row = y; row < H - y; row++) {
    for (let p = row * W + x; p < (row + 1) * W - x; p++) {
      hist[gray[p] >> 4]++
      if (uv) hist[16 + hue(uv[p * 2]) * 14 + hue(uv[p * 2 + 1])]++
    }
  }
  for (let k = 0; k < BINS; k++) hist[k] /= area
  return area / N
}

// Summed total variation in luma and joint chroma. Spatial support is
// required independently: similar palettes alone cannot disprove an edit.
function distance(a, b) {
  let d = 0
  for (let k = 0; k < BINS; k++) d += Math.abs(a[k] - b[k])
  return d / 2
}

function correlation(a, b) {
  let aa = 0, bb = 0, ab = 0, s = 0, t = 0, n = 0
  for (let p = 0; p < N; ++p) {
    const v = a[p], w = b[p]
    if (v <= 20 && w <= 20) continue
    s += v; t += w; aa += v * v; bb += w * w; ab += v * w; n++
  }
  const x = aa * n - s * s, y = bb * n - t * t
  if (n < N / 6 || Math.min(x, y) < 100 * n * n) return 0
  return (ab * n - s * t) / Math.sqrt(x * y)
}

// A sweep between two stable compositions is navigable even when no single
// frame jump is a cut. Compare across and within the flanks on the real PTS
// axis. At high frame rates shorten the window instead of growing the ring.
function sequenceContext(data, timeAt) {
  const { kind, confidence, flags, score, spot } = data
  const look = new Uint8Array(kind.length), peaks = new Uint8Array(kind.length)
  const SIMILAR = 1, NEGATIVE = 2, MATTED = 4, DISTINCT = 8, CLIPPED = 16
  const ring = Array.from({ length: timeAt ? 64 : 2 }, () => new Float32Array(BINS))
  const times = new Float64Array(ring.length)
  const mask = ring.length - 1
  let fraction = 1
  function sweep(i) {
    if (i < 5) return
    const last = times[i & mask], limit = Math.max(0, i - mask)
    const step = Math.min(0.15, (last - times[limit & mask]) / 4)
    if (step < 0.08 && !limit) return
    const at = (j, n) => {
      while (j > limit && times[j & mask] > last - n * step) j--
      return j
    }
    const c = at(i, 1), b = at(c, 3), a = at(b, 4)
    if (a === b || b + 1 >= c || c === i || last - times[a & mask] > 0.8) return
    const A = ring[a & mask], B = ring[b & mask], C = ring[c & mask], D = ring[i & mask]
    const across = Math.min(distance(A, D), distance(B, C))
    if (across < 0.62) return
    const contrast = across - 0.5 * (distance(A, B) + distance(C, D))
    if (contrast < 0.4) return
    let sum = 0, best = 0, peak = 0, steps = 0
    for (let j = b + 1; j <= c; j++) {
      sum += score[j]
      if (score[j] >= 1.5) steps++
      const v = score[j] / (1 + Math.abs(last - times[j & mask] - 2 * step) / step)
      if (v > best) { peak = j; best = v }
    }
    if (steps >= 2 && sum >= 15) peaks[peak] = Math.max(peaks[peak], byte(contrast / 2))
  }
  function push(i, a, b, uv, m) {
    const left = ring[(i - 1) & mask], right = ring[i & mask], previous = fraction
    if (i && !score[i]) right.set(left)
    else fraction = distribution(right, b, uv)
    if (timeAt) { times[i & mask] = timeAt(i); sweep(i) }
    const area = Math.max(fraction, previous)
    if (!i || score[i] < Math.min(6, COLOR_JUMP * area)) return
    // A burnt-in mark or subtitle can defeat the low-variance test. Only
    // annotate this broader case; it is never evidence to erase an edit.
    if (m.white || m.delta >= 60 && right[14] + right[15] >= 0.9 && kind[i] === CUT) {
      look[i] = CLIPPED; return
    }
    const d = distance(left, right)
    const r = correlation(a, b)
    if (r >= 0.2 && d <= 0.52 && m.color < 14 && m.delta >= 6) look[i] = SIMILAR
    else if (r < -0.58 && m.delta > 115 && m.color < 12) look[i] = NEGATIVE
    else if (area <= 0.75 && Math.abs(previous - fraction) < 0.05 && kind[i] === CHANGE &&
        (m.delta >= 17 * area && m.active >= 0.4 * area || m.color >= COLOR_JUMP * area) && !m.exposure) {
      if (d >= 0.8 && (r < 0.2 || m.color >= COLOR_JUMP * area)) look[i] = DISTINCT
      else if (r < 0.2 || d >= 0.55) look[i] = MATTED
    }
  }
  const near = (i, j, seconds) => !timeAt || Math.abs(timeAt(i) - timeAt(j)) <= seconds
  function review(links, hints) {
    for (let i = 1; i < kind.length; i++) {
      if (look[i] & (MATTED | DISTINCT) && kind[i] === CHANGE && !(flags[i] & REPEATED_LAYOUT)) {
        let stable = i > 1 && i + 1 < kind.length
        for (let j = Math.max(1, i - 6); j <= Math.min(i + 6, kind.length - 1); j++) {
          // A directly verified one-frame return has two edges. Do not
          // reject one just because the other is strong too.
          if (j === i || (Math.abs(j - i) === 1 && links[Math.max(i, j)] === RETURN)) continue
          if (score[j] > 0.24 * score[i] && near(i, j, 0.13)) stable = false
        }
        if (stable || look[i] === DISTINCT) { kind[i] = CUT; confidence[i] = byte(0.45) }
      }
      if (kind[i] !== CUT || !(look[i] & (SIMILAR | NEGATIVE)) || links[i] === RETURN || links[i + 1] === RETURN) continue
      let support = 0, flanks = 0
      for (const dir of [-1, 1]) {
        for (let n = 1, j = i + dir; n <= 5 && j >= 1 && j < kind.length && near(i, j, 0.18); n++, j += dir) {
          if (score[j] < 6) continue
          if (n <= 2 && score[j] >= 35) flanks |= dir < 0 ? 1 : 2
          if (look[j] !== SIMILAR) break
          if (score[j] >= score[i] * 0.4) support++
        }
      }
      if (look[i] === NEGATIVE && flanks === 3) flags[i] = INVERSION
      // A single cell can also settle when a fast object leaves it. Keep
      // that cell for navigation. Require extra neighbours in that case,
      // and never use this rule to erase a local edit under a relight.
      else if (look[i] === SIMILAR && support >= 2 && (!(spot[i] & HELD) ||
        support >= 3 && !(hints[i] & (PATCH | EVEN)))) flags[i] = CONTINUITY
      else continue
      kind[i] = CHANGE; confidence[i] = 0
    }
  }
  function mark() {
    if (!timeAt) return
    for (let i = 1; i < kind.length; i++) {
      // A white or inverted insert can also bridge a real edit. Flag the
      // flanks for review, preserving their cut/flash evidence and ordinals.
      if (flags[i] & INVERSION || look[i] === CLIPPED) {
        for (const dir of look[i] === CLIPPED ? [1] : [-1, 1]) {
          let j = i + dir
          if (score[j] < 6) j += dir
          if (score[j] >= 35 && near(i, j, 0.18) && (kind[j] === CUT || kind[j] === FLASH)) {
            flags[j] |= IMPACT
            if (look[i] === CLIPPED) flags[i] |= IMPACT
          }
        }
      }
      if (!peaks[i] || (kind[i] !== CHANGE && kind[i] !== MOTION)) continue
      let keep = true
      for (let j = Math.max(1, i - mask); j <= Math.min(i + mask, kind.length - 1); j++) {
        if ((kind[j] >= CUT || peaks[j] > peaks[i] || peaks[j] === peaks[i] && j < i) && near(i, j, 0.4)) { keep = false; break }
      }
      if (keep) flags[i] |= REFRAME
    }
  }
  return { push, review, mark }
}

const valid = v => Number.isFinite(v) && v >= 0 && v <= 255

export function createMovement({ count, width, height, timeAt, onCells }) {
  if (!Number.isSafeInteger(count) || count < 0 || count > 2_000_000 ||
      ![width, height].every(v => Number.isSafeInteger(v) && v > 0)) throw new RangeError('Invalid movement dimensions')
  const blocks = Math.ceil(width / 32) * Math.ceil(height / 32)
  const bytes = () => new Uint8Array(count), floats = () => new Float32Array(count)
  const data = {
    kind: bytes(), confidence: bytes(), flags: bytes(), score: floats(), dx: floats(), dy: floats(), scale: floats(),
    x: floats(), y: floats(), localDx: floats(), localDy: floats(), localConfidence: bytes(),
    start: new Uint32Array(count), end: new Uint32Array(count), trackDx: floats(), trackDy: floats(),
    spot: new Uint32Array(count),
  }
  const sequence = sequenceContext(data, timeAt)
  const points = new Int16Array(18), gains = new Float64Array(18), offsets = new Float64Array(18)
  const links = bytes(), hints = bytes(), sorted = new Float32Array(CELLS)
  const windows = [new Float32Array(CELLS), new Float32Array(CELLS)]
  const colors = onCells && new Float32Array(CELLS)
  let old = new Uint8Array(N), previous = new Uint8Array(N), prevMetrics, seen = 0, done = false
  let chroma, haveUV = false

  function push({ index, gray, uv, width, height, delta, colorDelta, changed, colorBackDelta }) {
    if (index !== seen || index >= count || width !== W || height !== H || !(gray instanceof Uint8Array) ||
        gray.length !== N || !valid(delta) || !valid(colorDelta) || (colorBackDelta !== undefined && !valid(colorBackDelta)) ||
        uv != null && (!(uv instanceof Float64Array) || uv.length !== 2 * N) ||
        !Number.isSafeInteger(changed) || changed < 0 || (!index && (changed || colorDelta || delta))) {
      throw new RangeError('Invalid or non-contiguous movement input')
    }
    data.score[index] = Math.max(delta, colorDelta)
    let uniform
    if (uv && haveUV && colorDelta) uniform = tint(uv, chroma, sorted, data, index, colors)
    else if (colors) colors.fill(0)
    const left = windows[(index + 1) & 1], right = windows[index & 1]
    const m = changed ? measure(old, previous, gray, points, gains, offsets) : { gain: 1, offset: 0 }
    locate(previous, gray, m, right, sorted)
    // Borrowed, synchronous views: consume all local residuals while both
    // sides are available, before rotating any planes. Never re-decode here.
    onCells?.(index, previous, gray, right, haveUV ? chroma : undefined, uv, colors)
    if (uv && (colorDelta || !haveUV)) {
      chroma ??= new Float64Array(2 * N)
      chroma.set(uv)
    }
    haveUV = !!uv
    if (changed) {
      m.delta = delta; m.color = colorDelta; m.coverage = changed / blocks
      analyze(data, index, previous, gray, points, m)
      if ((data.flags[index] & data.flags[index - 1] & LOCAL) && !connected(old, previous, gray, data, index)) hints[index] = BREAK
      if (prevMetrics && data.kind[index] !== MOTION) links[index] = relation(prevMetrics, m, colorBackDelta)
      if (data.kind[index] === CUT) {
        if (m.white && colorDelta < COLOR_JUMP) hints[index] = WHITE
        const compatible = colorDelta < COLOR_JUMP || uniform !== false
        if (m.shared && compatible) {
          hints[index] = m.localized ? PATCH : EVEN
          // Without spatial UV, keep the two-step guard. A failed comparison
          // can begin a new run, but cannot validate an earlier transition.
          if (colorDelta >= COLOR_JUMP && uniform === undefined &&
              (!prevMetrics || !coherentColor(prevMetrics.color, colorDelta, colorBackDelta))) hints[index] |= RESTART
          if (m.localized && prevMetrics?.localized && returning(old, gray, prevMetrics, m, left, right)) hints[index] |= BACK
        }
      } else if (data.kind[index] === CHANGE && !m.exposure && !m.shared && delta >= 8 && m.active >= 0.5 && m.spread >= 0.75) {
        hints[index] = WEAK
      }
    } else {
      data.confidence[index] = index ? 255 : 0
    }
    sequence.push(index, previous, gray, uv, m)
    spots(data, index, old, gray, prevMetrics, m, left, right)
    prevMetrics = changed && data.kind[index] !== MOTION ? m : undefined
    old.set(gray)
    const saved = previous
    previous = old; old = saved
    seen++
  }

  function finish() {
    if (seen !== count) throw new RangeError('Incomplete movement input')
    if (!done) {
      effects(data, hints)
      sequence.review(links, hints)
      transitions(data, links, hints)
      paths(data, hints)
      sequence.mark()
      done = true
    }
    return data
  }
  return { push, finish }
}

export function movementKind(data, index) {
  if (!Number.isInteger(index) || index < 0 || index >= data.kind.length) throw new RangeError('Invalid movement index')
  return names[data.kind[index]]
}

export function movementAt(data, i) {
  const kind = movementKind(data, i)
  const item = { kind, dx: round(data.dx[i]), dy: round(data.dy[i]),
    confidence: round(data.confidence[i] / 255), score: round(data.score[i]) }
  if (data.flags[i] & REPEATED_LAYOUT) item.repeatedLayout = true
  if (data.flags[i] & CONTINUITY) item.continuity = true
  if (data.flags[i] & INVERSION) item.inversion = true
  if (data.flags[i] & IMPACT) item.impact = true
  if (data.flags[i] & REFRAME) item.reframe = true
  if (kind === 'motion') {
    item.scope = data.flags[i] & LOCAL ? 'local' : 'global'
    if (data.scale?.[i]) { item.scale = round(data.scale[i]); item.scaleConfidence = item.confidence }
    item.trackStart = data.start[i]; item.trackDx = round(data.trackDx[i]); item.trackDy = round(data.trackDy[i])
    if (item.scope === 'local') { item.x = round(data.x[i]); item.y = round(data.y[i]) }
    if (data.localConfidence[i]) item.local = { x: round(data.x[i]), y: round(data.y[i]),
      dx: round(data.localDx[i]), dy: round(data.localDy[i]), confidence: round(data.localConfidence[i] / 255) }
  } else if (kind === 'gradual') {
    item.startIndex = data.start[i]; item.endIndex = data.end[i]
  } else if (kind === 'flash') {
    item.flashIndex = data.start[i]
    if (data.flags[i] & ALSO_CUT) item.cutCandidate = true
  }
  return item
}

// Keep two *different* opportunities per time stratum: some context and
// the largest local innovation. The latter can be just one display frame.
// This is not the exact tile index (nor a copy of the media). 16 x 9 means
// of the shared luma proxy let a later query price redundant views cheaply.
import { pointAt } from './clock.mjs'

const bins = 144, cells = 144, stride = 4 + cells
export const sketchBytes = 2 * bins * stride
export const sketchScratch = sketchBytes + 4096

export function createSketch(c) {
  const start = pointAt(c, 0), duration = c.end - start
  const slots = new Uint8Array(sketchBytes), words = new DataView(slots.buffer)
  let group = -1, distance, high, count = 0
  function keep(p, i, plane) {
    const offset = stride * p
    words.setUint32(offset, i + 1)
    for (let cell = 0; cell < cells; cell++) {
      const first = (cell >> 4) * 576 + (cell & 15) * 6
      let value = 0
      for (let x = first; x < first + 576; x += 96) {
        value += plane[x] + plane[x + 1] + plane[x + 2] + plane[x + 3] + plane[x + 4] + plane[x + 5]
      }
      slots[offset + 4 + cell] = Math.min(255, Math.max(0, Math.round(value / 36)))
    }
  }
  function push(i, plane, error) {
    if (i !== count++ || plane.length !== 96 * 54) throw new RangeError('Discontinuous proxy')
    const t = (pointAt(c, i) - start) * bins / duration, k = Math.min(bins - 1, Math.floor(t))
    if (group !== k) { group = k; high = 0; distance = Infinity }
    const d = Math.abs(t - k - 0.5)
    if (d < distance) { keep(2 * k, i, plane); distance = d }
    if (!error) return
    let total = 0, peak = 0
    for (let j = 0; j < cells; j++) { total += error[j]; peak = Math.max(peak, error[j]) }
    const energy = total / cells + peak / 16
    if (energy > high) { keep(2 * k + 1, i, plane); high = energy }
  }
  function finish() {
    if (count !== c.count) throw new RangeError('Incomplete proxy')
    let n = 0
    for (let p = 0; p < slots.length; p += 2 * stride) {
      const a = words.getUint32(p), b = words.getUint32(p + stride)
      if (!a) continue
      if (b && b < a) {
        const swap = slots.slice(p, p + stride)
        slots.copyWithin(p, p + stride, p + stride * 2)
        slots.set(swap, p + stride)
      }
      const size = b && b !== a ? stride * 2 : stride
      if (n < p) slots.copyWithin(n, p, p + size)
      n += size
    }
    return slots.slice(0, n)
  }
  return { push, finish }
}

// Measure both broad differences and concentrated ones (a small panel, a
// digit changing in an otherwise still interface). No text or color claims.
function difference(a, b) {
  let sum = 0, peak = 0
  for (let j = 0; j < cells; j++) {
    const d = Math.abs(a[j] - b[j])
    sum += d
    if (d > peak) peak = d
  }
  return sum / cells + peak / 12
}

export function statesOf(data, first, stop) {
  if (!data) return []
  const states = [], words = new DataView(data.buffer, data.byteOffset, data.byteLength)
  for (let p = 0; p < data.length; p += stride) {
    const i = words.getUint32(p) - 1
    if (i < first || i >= stop) continue
    states.push({ i, vector: data.subarray(p + 4, p + stride) })
  }
  if (states.length < 2) return []
  const median = new Uint8Array(cells), column = new Uint8Array(states.length)
  for (let j = 0; j < cells; j++) {
    for (let n = 0; n < states.length; n++) column[n] = states[n].vector[j]
    median[j] = column.sort()[column.length >> 1]
  }
  for (const [j, s] of states.entries()) {
    s.contrast = difference(s.vector, median)
    s.step = j ? difference(s.vector, states[j - 1].vector) : 0
    let sum = 0, square = 0
    for (const y of s.vector) { sum += y; square += y * y }
    s.flat = square / cells - (sum / cells) ** 2 < 16
  }
  return states
}

// Only a hint about redundancy. A remote sketch is not evidence of what
// the caller saw. Keep strongest, on-clock local events independently.
export function distinctness(states, returned) {
  if (!states.length) return { observe() {}, weight: () => 1 }
  const byIndex = new Map(states.map(s => [s.i, s]))
  const observed = new Set()
  function observe(i) {
    const seen = byIndex.get(i)
    if (!seen || observed.has(i)) return
    observed.add(i)
    for (const s of states) s.nearest = Math.min(s.nearest ?? Infinity, difference(seen.vector, s.vector))
  }
  for (const s of states) if (returned.has(s.i)) observe(s.i)
  return { observe, weight(i) {
    const distance = byIndex.get(i)?.nearest
    return distance == null ? 1 : 0.4 + 0.6 * distance / (distance + 3)
  } }
}

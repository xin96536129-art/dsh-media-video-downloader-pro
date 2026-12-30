import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as motion from '../lib/observe/movement.mjs'

const width = 96, height = 54, size = width * height
const image = f => Uint8Array.from({ length: size }, (_, p) => f(p % width, Math.floor(p / width)))
const solid = v => image(() => v)
const texture = seed => image(() => 36 + ((seed = (Math.imul(seed, 22695477) + 1) >>> 0) >>> 25))
const seq = (count, f) => Array.from({ length: count }, (_, i) => f(i))
const mae = (a, b) => a.reduce((s, v, p) => s + Math.abs(v - b[p]), 0) / a.length
const boundaries = a => a.flatMap((e, i) => e.kind === 'cut' || e.cutCandidate ? [i] : [])
function scan(frames, colors) {
  // The caller owns the synchronous callback views and recycles them.
  const s = motion.createMovement({ count: frames.length, width, height })
  const gray = solid(0), uv = colors && new Float64Array(2 * size)
  frames.forEach((a, index) => {
    gray.set(a)
    if (uv) uv.set(colors[index])
    const delta = index ? mae(a, frames[index - 1]) : 0
    const colorDelta = uv && index ? mae(uv, colors[index - 1]) : 0
    const colorBackDelta = uv && index > 1 ? mae(uv, colors[index - 2]) : 0
    s.push({ index, gray, uv, width, height, delta, colorDelta, colorBackDelta, changed: delta || colorDelta ? 6 : 0 })
    gray.fill(251); uv?.fill(-13)
  })
  const data = s.finish()
  assert.equal(s.finish(), data)
  const rows = frames.map((_, i) => motion.movementAt(data, i))
  const at = i => motion.movementSpot(data, i)
  return { data, rows, at }
}

test('a local held replacement and a single-frame return keep different evidence and the original ordinals', () => {
  const a = texture(6), b = a.slice()
  for (let y = 42; y < 48; y++) b.fill(230, y * width + 72, y * width + 78)
  const { rows, at, data } = scan([a, a, b, b, b, a, b, b])
  assert.deepEqual(boundaries(rows), [])
  assert.ok(data.spot instanceof Uint32Array)
  assert.equal(data.spot.byteLength, 4 * rows.length)
  assert.ok(Object.values(data).reduce((n, v) => n + v.byteLength, 0) <= rows.length * 64)
  assert.equal(motion.movementSpot({}, 1), undefined)
  assert.equal(at(0), undefined); assert.equal(at(1), undefined); assert.equal(at(7), undefined)
  assert.equal(at(2).cell, 7 * 16 + 12)
  assert.equal(at(2).persistent, true); assert.equal(at(2).pulse, false)
  assert.equal(at(2).before, 1); assert.equal(at(2).after, 1)
  assert.ok(at(2).strength > 110)
  assert.equal(at(5).pulse, true); assert.equal(at(5).persistent, false)
  assert.equal(at(6).pulse, false)
  assert.deepEqual(rows.slice(5, 7).map(r => [r.kind, r.flashIndex]), [['flash', 5], ['flash', 5]])
  const short = scan([a, b]).at(1)
  assert.equal(short.before, undefined); assert.equal(short.after, undefined)
  assert.equal(short.persistent, false); assert.equal(short.pulse, false)
})

test('light modulation retains a stable local replacement without creating other boundaries', () => {
  const a = texture(5), b = texture(95)
  const samples = seq(12, i => a.map((v, p) => {
    const x = p % width, y = Math.floor(p / width)
    const local = i >= 5 && x >= 24 && x < 42 && y >= 12 && y < 24
    return Math.round((local ? b[p] : v) * (i % 2 ? 0.7 : 1) + (i % 2 ? 76 : 0))
  }))
  const { at, rows } = scan(samples)
  assert.deepEqual(boundaries(rows), [5]) // Strong jump plus a durable layout conflict.
  assert.ok(at(5)?.persistent)
  assert.ok(at(5).cell % 16 >= 4 && at(5).cell % 16 <= 6 && [2, 3].includes(Math.floor(at(5).cell / 16)))
  assert.ok(seq(12, i => at(i)).every((spot, i) => i === 5 || !spot?.persistent))
})

test('two-frame texture pulses and repeated whiteouts are not edits; isolated one-frame inserts retain both sides', () => {
  const a = texture(8), b = a.map(v => Math.round(0.65 * v + 100)), white = solid(245)
  const held = scan(seq(16, i => (i >> 1) % 2 ? b : a)).rows
  assert.deepEqual(boundaries(held), [])
  assert.ok(held.slice(1).every((r, j) => j % 2 === 0 ? r.kind === 'still' : r.repeatedLayout))
  const pulses = scan(seq(32, i => [4, 12, 20, 28].includes(i) ? white : a)).rows
  assert.deepEqual(boundaries(pulses), [])
  assert.equal(pulses.filter(r => r.kind === 'flash').length, 8)
  for (const b of [white, texture(3)]) assert.deepEqual(boundaries(scan([a, a, b, a, a]).rows), [2, 3])
  assert.deepEqual(boundaries(scan([a, a, b, b, a, a]).rows), [2, 4])
})

test('nonuniformly spaced exposure pulses tolerate small sensor noise but cannot erase a new scene', () => {
  const a = texture(219), b = texture(913), white = solid(252)
  const pulses = scan(seq(41, i => [3, 10, 14, 25, 31, 39].includes(i) ? white : i < 20 ? a : b))
  assert.deepEqual(boundaries(pulses.rows), [20])
  const steps = [2, 5, 7, 9, 12, 14, 18, 21, 23]
  const t = scan(seq(26, i => a.map((v, p) => {
    const exposure = steps.filter(j => i >= j).length & 1
    return Math.round(exposure ? v * 0.6 + 104 : v) + ((i + p) % 3)
  })))
  assert.deepEqual(boundaries(t.rows), [])
  assert.ok(steps.every(i => t.rows[i].repeatedLayout))
})

test('weak sustained steps need quiet context on both sides; a ramp or textured exposure is not enough', () => {
  const p = solid(70), q = solid(81), a = texture(17), brighter = a.map(v => v + 11)
  const { rows } = scan([p, p, q, q, q, p, p])
  assert.deepEqual(boundaries(rows), [2, 5])
  assert.ok(rows[2].confidence > 0 && rows[2].confidence < 0.5)
  const dim = seed => texture(seed).map(v => 88 + (v & 31))
  const first = dim(29), last = dim(391)
  assert.deepEqual(boundaries(scan([first, first, last, last]).rows), [2])
  for (const f of [[p, q], [p, p, q], [p, q, q], [a, a, brighter, brighter], [p, p, q, p, p],
    [70, 70, 81, 92, 103, 114, 114].map(solid)]) assert.deepEqual(boundaries(scan(f).rows), [])
})

test('equal luma with unrelated alternating chroma patterns is not a uniform tint or a luma spot', () => {
  const a = texture(2)
  for (const pattern of [i => i % 21 < 10, i => i & 2]) {
    const b = Float64Array.from({ length: size * 2 }, (_, i) => pattern(i) ? 175 : 38)
    const c = b.map(v => 220 - v)
    const { rows, data } = scan(seq(9, () => a), seq(9, i => i & 1 ? b : c))
    assert.deepEqual(boundaries(rows), seq(8, i => i + 1))
    assert.ok(data.spot.every(v => !v))
  }
})

test('an isolated one-code U change and a stronger luma change in the same source tile have independent hints', () => {
  const a = solid(55), b = a.slice()
  for (let row = 0; row < 6; row++) b.fill(210, row * width, row * width + 6)
  const flat = new Float64Array(2 * size).fill(127), detail = flat.slice()
  detail[(28 * width + 25) * 2]++
  const { data, at } = scan([a, a, b, b, b], [flat, flat, detail, detail, flat])
  assert.equal(at(2).cell, 0)
  assert.ok(data.chroma instanceof Uint16Array)
  const code = 256 + 4 * 16 + 4 + 1
  assert.deepEqual(Array.from(data.chroma), [0, 0, code, 0, code])
  assert.equal(at(4), undefined)
  const scattered = flat.map((v, i) => v + (i % 3))
  assert.equal(scan([a, a], [flat, scattered]).data.chroma, undefined)
  assert.equal(scan([a, b]).data.chroma, undefined)
})

test('missing UV cannot turn unrelated held colour steps into a verified tint sequence', () => {
  const gray = texture(28), s = motion.createMovement({ count: 10, width, height })
  for (let index = 0; index < 10; ++index) {
    const shift = index > 0 && index % 2 === 0
    s.push({ index, gray, width, height, delta: 0, colorDelta: shift ? 55 : 0,
      colorBackDelta: index > 1 ? 55 : 0, changed: shift ? 6 : 0 })
  }
  const data = s.finish()
  assert.deepEqual(boundaries(seq(10, i => motion.movementAt(data, i))), [2, 4, 6, 8])
})

test('a change of local target breaks a nearby path, while one translating patch retains displacement', () => {
  const draw = (u, v) => image((x, y) => {
    if (x >= u && x < u + 5 && y >= 10 && y < 15) return 230
    if (x >= 25 && x < 30 && y >= v && y < v + 5) return 180
    return 27
  })
  const { rows } = scan([draw(14, 18), draw(16, 18), draw(18, 18), draw(18, 20), draw(18, 22)])
  assert.deepEqual(rows.slice(1).map(r => r.scope), ['local', 'local', 'local', 'local'])
  assert.deepEqual(rows.slice(1).map(r => r.trackStart), [1, 1, 3, 3])
  assert.ok(Math.abs(rows[2].trackDx * width - 4) < 0.1)
  assert.ok(Math.abs(rows[4].trackDy * height - 4) < 0.1)
})

test('a second nearby target moving in the same direction must not inherit a displacement', () => {
  const draw = (dx, step) => image((x, y) => {
    if (x >= 15 + dx && x < 20 + dx && y >= 14 && y < 19) return 234
    if (x >= 26 + step && x < 31 + step && y >= 20 && y < 25) return 187
    return 26
  })
  const { rows } = scan([draw(0, 0), draw(2, 0), draw(4, 0), draw(4, 2), draw(4, 4)])
  assert.deepEqual(rows.slice(1).map(r => r.trackStart), [1, 1, 3, 3])
  assert.ok(rows.slice(1).every(r => r.scope === 'local' && Math.abs(r.dx * width - 2) < 0.1))
})

test('coherent high-contrast overlays alone cannot explain a change of the underlying scene', () => {
  const overlay = (base, off) => base.map((v, p) => {
    const x = p % width - off, y = Math.floor(p / width)
    if (x < 0 || x % 32 < 6 || x % 32 >= 18 || y % 27 < 6 || y % 27 >= 18) return 56 + (v >> 1)
    return ((y * 139 + x * 131 + x * y * 117) & 1) ? 247 : 4
  })
  const a = overlay(texture(1020), 0), b = overlay(texture(399), 3)
  assert.deepEqual(boundaries(scan([a, a, b, b]).rows), [2])
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMovement, movementAt } from '../lib/observe/movement.mjs'

const width = 96, height = 54, n = width * height
const seq = (length, f) => Array.from({ length }, (_, i) => f(i))
const image = f => Uint8Array.from({ length: n }, (_, p) => f(p % width, Math.floor(p / width), p))
const texture = seed => image(() => 35 + ((seed = Math.imul(seed, 1664525) + 1013904223) >>> 25))
const mae = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length
const cuts = rows => rows.flatMap((e, i) => e.kind === 'cut' || e.cutCandidate ? [i] : [])
function scan(frames, timeAt = i => i / 30, colors) {
  const m = createMovement({ count: frames.length, width, height, timeAt })
  frames.forEach((gray, index) => {
    const delta = index ? mae(gray, frames[index - 1]) : 0
    const colorDelta = index && colors ? mae(colors[index], colors[index - 1]) : 0
    const colorBackDelta = index > 1 && colors ? mae(colors[index], colors[index - 2]) : 0
    m.push({ index, width, height, gray, uv: colors?.[index], delta, colorDelta, colorBackDelta, changed: delta || colorDelta ? 6 : 0 })
  })
  const data = m.finish()
  return frames.map((_, i) => movementAt(data, i))
}

test('fast displaced texture retains changes without a cut on every frame; distant VFR edges do not vote', () => {
  const pattern = texture(83)
  const frames = seq(10, k => image((x, y, p) => {
    const j = (x + k * 19) % width
    return 30 + (x < 48 ? 0 : 65) + Math.floor(pattern[p - x + j] * 0.85)
  }))
  const near = scan(frames), far = scan(frames, i => i * 2)
  assert.ok(near.slice(1).every(e => e.score > 17 && e.kind !== 'still'))
  assert.ok(near.filter(e => e.continuity).length >= 7)
  assert.equal(cuts(near).length, 0)
  assert.deepEqual(cuts(far), seq(9, i => i + 1))
})

test('same palette does not suppress independent fast cuts, isolated inserts or a permanent replacement', () => {
  const a = texture(97), b = texture(12835)
  const frames = seq(20, i => texture(i * 89 + 9))
  assert.deepEqual(cuts(scan(frames)), seq(19, i => i + 1))
  assert.deepEqual(cuts(scan([a, a, b, a, a, b, b])), [2, 3, 5])
  assert.deepEqual(cuts(scan([a, b, a, b, a, b])), [1, 2, 3, 4, 5])
})

test('thick horizontal and vertical mattes: no time subsampling, keep luma and chroma-only edit edges', () => {
  for (const show of [(x, y) => y >= 19 && y < 35, x => x >= 34 && x < 62]) {
    const matte = a => image((x, y, p) => show(x, y) ? a[p] : 16)
    const a = matte(texture(123)), b = matte(texture(1003))
    assert.deepEqual(cuts(scan([a, a, a, b, b, b])), [3])
    assert.deepEqual(cuts(scan([a, a, b, a, a])), [2, 3])
    const uv = v => Float64Array.from({ length: 2 * n }, (_, k) => show((k >> 1) % width, Math.floor(k / (2 * width))) ? v : 128)
    const c = uv(116), d = uv(135)
    assert.deepEqual(cuts(scan([a, a, a, a, a], undefined, [c, c, d, d, d])), [2])
  }
})

test('two-sided inversion and clipped impact neighbours stay inspectable, not declared a normal shot', () => {
  const a = texture(11), b = texture(77), ink = image((x, y) => (x * 7 + y * 3) % 13 < 2 ? 24 : 230)
  const inv = ink.map(v => 254 - v)
  const rows = scan([a, a, ink, inv, b, b])
  assert.ok(rows[3].inversion)
  assert.equal(rows[3].kind, 'change')
  assert.ok(rows[2].impact && rows[4].impact)
  assert.deepEqual(cuts(rows), [2, 4])
  const white = image(() => 245)
  const clip = scan([a, a, white, white, b, b])
  assert.deepEqual(cuts(clip), [2, 4])
  assert.ok(clip[2].impact && clip[4].impact)
  assert.ok(!scan([a, a, white, white, b, b], i => i)[4].impact)
  const marked = image((x, y) => x < 32 && y < 10 ? 40 : 235)
  const overlay = scan([a, a, marked, marked, b, b])
  assert.deepEqual(cuts(overlay), [2, 4])
  assert.ok(overlay[2].impact && overlay[4].impact)
  assert.ok(!scan([a, a, marked, marked, marked, marked])[2].impact)
})

test('slow composition switch on real PTS remains navigable without destroying motion or crossing a long hold', () => {
  for (const fps of [24, 60, 240]) {
    const frames = seq(fps, i => image((x, y) => {
      const u = Math.max(0, Math.min(width, (i / fps - 0.4) * width * 5))
      return x < u ? 194 + (x + y) % 16 : 50 + (x * 3 + y) % 16
    }))
    const rows = scan(frames, i => i / fps)
    const refs = rows.flatMap((e, i) => e.reframe ? [i / fps] : [])
    assert.deepEqual(cuts(rows), [])
    assert.ok(refs.length === 1 && Math.abs(refs[0] - 0.5) < 0.12, JSON.stringify({ fps, refs }))
    assert.ok(!scan(frames, i => i * 2).some(e => e.reframe))
  }
})

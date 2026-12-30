import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMovement, movementAt, movementKind } from '../lib/observe/movement.mjs'

const width = 96, height = 54
const source = { width: 320, height: 180 }
const image = fn => Uint8Array.from({ length: width * height }, (_, i) => fn(i % width, Math.floor(i / width)))
const solid = n => image(() => n)
const sequence = (n, fn) => Array.from({ length: n }, (_, i) => fn(i))
const near = (actual, target, tolerance = 0.1) => assert.ok(Math.abs(actual - target) < tolerance, `${actual} ≠ ${target}`)

function texture(seed) {
  return image(() => 52 + ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 25))
}

function shift(src, dx, dy) {
  return image((x, y) => src[((height + y - dy) % height) * width + (width + x - dx) % width])
}

// Inverse-map destination pixel centres, filling uncovered borders rather
// than wrapping them. The oracle transforms the whole image, not features.
function warp(src, scale, dx, dy, angle = 0) {
  return image((x, y) => {
    const u = x + 0.5 - width / 2 - dx, v = y + 0.5 - height / 2 - dy
    const a = (u * Math.cos(angle) + v * Math.sin(angle)) / scale + width / 2 - 0.5
    const b = (v * Math.cos(angle) - u * Math.sin(angle)) / scale + height / 2 - 0.5
    const i = Math.floor(a), j = Math.floor(b), p = i + j * width
    if (i < 0 || j < 0 || i >= width - 1 || j >= height - 1) return 0
    const row = k => src[k] * (1 - a + i) + src[k + 1] * (a - i)
    return Math.round(row(p) * (1 - b + j) + row(p + width) * (b - j))
  })
}

// One shared callback buffer, overwritten even after the last callback. Scalar
// chroma values stand in for uniform test cards (no implied spatial detail).
function scan(frames, chroma = [], withBack = true) {
  const count = frames.length, stream = createMovement({ count, ...source })
  const gray = solid(0)
  frames.forEach((frame, index) => {
    gray.set(frame)
    const delta = index ? gray.reduce((sum, v, j) => sum + Math.abs(v - frames[index - 1][j]), 0) / gray.length : 0
    const difference = n => chroma.length && index >= n ? Math.abs(chroma[index] - chroma[index - n]) : 0
    const colorDelta = difference(1)
    stream.push({ index, gray, width, height, delta, colorDelta, changed: delta || colorDelta ? 60 : 0,
      ...(withBack && { colorBackDelta: difference(2) }) })
    gray.fill(0)
  })
  const data = structuredClone(stream.finish())
  assert.ok(Object.values(data).every(ArrayBuffer.isView))
  assert.ok(Object.values(data).reduce((bytes, a) => bytes + a.byteLength, 0) <= count * 64)
  return frames.map((_, i) => {
    const item = movementAt(data, i)
    assert.equal(item.kind, movementKind(data, i))
    assert.ok(item.confidence >= 0 && item.confidence <= 1)
    assert.deepEqual(JSON.parse(JSON.stringify(item)), item)
    return item
  })
}

test('no invented frame pairs, no silent gaps, no inference of source equality from a thumbnail', () => {
  const s = createMovement({ count: 3, ...source })
  const first = { index: 0, gray: solid(48), width, height, delta: 0, colorDelta: 0, changed: 0 }
  for (const patch of [{ index: 1 }, { width: 54 }, { gray: new Uint8Array(0) }, { delta: NaN }, { colorDelta: -1 }]) {
    assert.throws(() => s.push({ ...first, ...patch }))
  }
  s.push(first)
  assert.throws(() => s.push(first))
  assert.throws(() => s.finish())
  s.push({ ...first, index: 1, changed: 1 })
  s.push({ ...first, index: 2 })
  const data = s.finish()
  assert.deepEqual(movementAt(data, 0), { kind: 'still', dx: 0, dy: 0, confidence: 0, score: 0 })
  assert.equal(movementKind(data, 1), 'change')
  assert.equal(movementKind(data, 2), 'still')
  assert.throws(() => movementAt(data, 3))
  assert.throws(() => movementKind(data, -1))
  assert.throws(() => s.push({ ...first, index: 3 }))
})

test('wide motion survives high pairwise difference, reversals and a hard cut resets the path', () => {
  const a = texture(1), b = texture(532)
  const rows = scan([...sequence(12, i => shift(a, i * 4, -i * 2)), b, shift(b, -3, 2), b, shift(b, -3, 2)])
  for (let i = 1; i < 12; i++) {
    const r = rows[i]
    assert.equal(r.kind, 'motion')
    assert.equal(r.scope, 'global')
    near(r.dx * width, 4); near(r.dy * height, -2)
    assert.ok(r.confidence > 0.6)
    assert.equal(r.trackStart, 1)
    near(r.trackDx * width, 4 * i); near(r.trackDy * height, -2 * i)
  }
  assert.equal(rows[12].kind, 'cut')
  assert.equal(rows[12].dx, 0)
  for (const [j, r] of rows.slice(13).entries()) {
    assert.equal(r.kind, 'motion')
    near(r.dx * width, j === 1 ? 3 : -3)
    assert.equal(r.trackStart, 13)
  }
})

test('partial-pixel motion is measured against texture, not inferred from frame rate', () => {
  const a = texture(31), b = shift(a, 1, 0)
  const r = scan([a, a.map((v, i) => Math.round(v * 0.65 + b[i] * 0.35))])[1]
  assert.equal(r.scope, 'global')
  near(r.dx * width, 0.35); near(r.dy * height, 0)
})

test('high-difference wide translations with exposed borders are not cuts', () => {
  const a = texture(713)
  for (const [dx, dy] of [[19, 0], [-22, 7], [3, -13], [14, 11]]) {
    const r = scan([a, warp(a, 1, dx, dy)])[1]
    assert.equal(r.scope, 'global')
    near(r.dx * width, dx); near(r.dy * height, dy)
    assert.equal(r.scale, undefined)
  }
})

test('global scale uses centre displacement; rotation and local expansion are not uniform scale', () => {
  const a = texture(1935)
  for (const scale of [0.94, 1.07]) {
    const r = scan([a, warp(a, scale, -1.5, 2)])[1]
    assert.equal(r.scope, 'global')
    near(r.dx * width, -1.5, 0.5); near(r.dy * height, 2, 0.5)
    near(r.scale, scale, 0.015)
    assert.ok(r.scaleConfidence > 0 && r.scaleConfidence <= 1)
  }
  const expanded = warp(a, 1.07, 0, 0)
  const local = image((x, y) => (x > 25 && x < 72 && y >= 16 && y < 39 ? expanded : a)[y * width + x])
  for (const b of [local, warp(a, 1, 0, 0, 0.1), texture(183), shift(a, 2, -3)]) {
    const r = scan([a, b])[1]
    assert.equal(r.scale, undefined); assert.equal(r.scaleConfidence, undefined)
  }
})

test('a moving patch is local; it can move against a panning background', () => {
  const a = texture(321)
  const patch = (i, bg) => image((x, y) => {
    const u = x - 12 - i * 2, v = y - 13 - i
    return u >= 0 && u < 14 && v >= 0 && v < 12 ? (u + v) % 5 ? 243 : 7 : bg[y * width + x]
  })
  const local = scan(sequence(12, i => patch(i, solid(35))))
  for (let i = 1; i < local.length; i++) {
    const r = local[i]
    assert.equal(r.scope, 'local')
    near(r.dx * width, 2); near(r.dy * height, 1)
    near(r.x * width, 19 + (i - 1) * 2, 10); near(r.y * height, 19 + (i - 1), 9)
    near(r.trackDx * width, i * 2)
  }
  const [_, combined] = scan([patch(0, a), patch(1, shift(a, -2, 0))])
  assert.equal(combined.scope, 'global')
  near(combined.dx * width, -2)
  near(combined.local.dx * width, 2); near(combined.local.dy * height, 1)
})

test('a small flat foreground moving across stationary texture is not the background', () => {
  const textureBehind = texture(112)
  for (const size of [3, 7, 13]) {
    const patch = i => image((x, y) => {
      const u = x - 45 + 3 * i, v = y - 22 - 2 * i
      return u >= 0 && v >= 0 && u < size && v < size ? 240 : textureBehind[y * width + x]
    })
    for (const r of scan(sequence(6, patch)).slice(1)) {
      assert.equal(r.scope, 'local')
      near(r.dx * width, -3); near(r.dy * height, 2)
    }
  }
})

test('static backgrounds, sensor noise, a large lower band and periodic textures', () => {
  const a = texture(17)
  const noise = scan(sequence(20, i => texture(98 + i).map((v, j) => a[j] + (v % 7) - 3)))
  assert.ok(noise.every(r => r.kind === 'still' || r.kind === 'change'))
  const flatNoise = scan(sequence(20, i => texture(555 + i).map(v => 90 + v % 17)))
  assert.ok(flatNoise.slice(1).every(r => r.kind === 'change'))
  assert.equal(scan([a, a.map(v => v + 36)])[1].kind, 'change')
  const band = image((x, y) => y < 40 ? a[y * width + x] : 235)
  assert.equal(scan([a, a, band, band])[2].kind, 'change')
  const stripes = image(x => x % 4 < 2 ? 10 : 200)
  const repeated = scan([stripes, shift(stripes, 2, 0), stripes, shift(stripes, 2, 0)])
  assert.ok(repeated.slice(1).every(r => r.kind !== 'flash' && (r.kind !== 'motion' || r.confidence < 0.55)))
})

test('no minimum spacing for cuts, including consecutive and isoluminant cards', () => {
  for (const hold of [1, 2]) {
    const levels = sequence(30, i => Math.floor(i / hold) % 2 ? 196 : 34)
    for (const rows of [scan(levels.map(solid)), scan(levels.map(() => solid(125)), levels)]) {
      for (const [i, r] of rows.entries()) {
        const cut = i && !(i % hold)
        assert.equal(r.kind, cut ? 'cut' : 'still')
        assert.equal(r.score, cut ? 162 : 0)
      }
    }
  }
})

test('both edges of a one-frame return survive; a local flash is not a full-frame cut', () => {
  const a = solid(64), b = solid(200), c = a.slice()
  c[51 * width + 13] = 255
  for (const rows of [scan([a, b, a]), scan([a, a, a], [7, 182, 7]), scan([a, c, a])]) {
    for (const r of rows.slice(1)) {
      assert.equal(r.kind, 'flash')
      assert.equal(r.flashIndex, 1)
      assert.equal(Boolean(r.cutCandidate), r.score > 100)
    }
  }
  // Unsigned adjacent chroma distances do not prove that the first colour returned.
  assert.equal(scan([a, a, a], [1, 81, 161], false)[1].kind, 'cut')
  assert.equal(scan([a, a, a], [1, 81, 161])[1].kind, 'cut')
})

test('gradual ranges include the first and last changed edges; steady repeats are not fades', () => {
  const a = texture(71), b = texture(92)
  const mix = sequence(16, i => a.map((v, j) => Math.round((v * (15 - i) + b[j] * i) / 15)))
  for (const rows of [scan([a, ...mix, b]), scan(sequence(18, () => a), [10, ...sequence(16, i => 10 + i * 4), 70])]) {
    assert.equal(rows[1].kind, 'still')
    for (const r of rows.slice(2, -1)) {
      assert.equal(r.kind, 'gradual')
      assert.equal(r.startIndex, 2); assert.equal(r.endIndex, 16)
    }
    assert.equal(rows.at(-1).kind, 'still')
  }
  const levels = sequence(16, i => i % 2 ? 52 : 40)
  assert.ok(scan(levels.map(solid)).every(r => r.kind !== 'gradual'))
  assert.ok(scan(levels.map(() => a), levels).every(r => r.kind !== 'gradual'))
  const ramp = scan([60, 65, 70, 75, 80, 75, 70, 65, 60, 60, 65, 70, 75].map(solid))
  assert.deepEqual(ramp.slice(1, 9).map(r => r.startIndex), [1, 1, 1, 1, 5, 5, 5, 5])
  assert.equal(ramp[9].kind, 'still')
  assert.equal(ramp[10].startIndex, 10)
})

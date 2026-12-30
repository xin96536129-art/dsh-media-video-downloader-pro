import { root, cleanup } from './observe-harness.mjs'
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'

after(cleanup)
const { createEpisodeIndex, episodeBytes, episodesOf } = await import('../lib/observe/episodes.mjs')
const { createMovement, movementAt } = await import('../lib/observe/movement.mjs')
const { inspectClock, pointAt, seconds } = await import('../lib/observe/clock.mjs')
const { analyzeEdition } = await import('../lib/observe/atlas.mjs')
const { region } = await import('../lib/observe/visual.mjs')
const width = 96, height = 54, pixels = width * height
const seq = (n, f) => Array.from({ length: n }, (_, i) => f(i))
const clock = points => ({ count: points.length, origin: [500, 1000], num: 1, den: 1000,
  first: points[0], points, end: points.at(-1) + 40 })
const at = (c, i) => seconds(c, pointAt(c, i))
const difference = (a, b) => !b ? 0 : a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length
function scan(c, draw) {
  const index = createEpisodeIndex(c)
  const stream = createMovement({ count: c.count, width, height, timeAt: i => at(c, i), onCells: index.onCells })
  const gray = new Uint8Array(pixels), uv = new Float64Array(2 * pixels)
  let previous, oldUV, backUV
  for (let i = 0; i < c.count; i++) {
    gray.fill(70); uv.fill(126); draw(gray, uv, i)
    const delta = difference(gray, previous), colorDelta = difference(uv, oldUV)
    stream.push({ index: i, width, height, gray, uv, delta, colorDelta, colorBackDelta: difference(uv, backUV),
      changed: delta || colorDelta ? 6 : 0 })
    previous = gray.slice(); backUV = oldUV; oldUV = uv.slice()
    gray.fill(254); uv.fill(3)
  }
  const motion = stream.finish()
  for (let i = 1; i < c.count; ++i) index.edge(i, movementAt(motion, i))
  const episodes = index.finish()
  assert.ok(!episodes || episodes.buffer.byteLength <= episodeBytes)
  return { main: { meta: { videoClock: c, sourceWidth: width, sourceHeight: height, rotation: 0, sar: [1, 1] } },
    analysis: { motion, episodes } }
}

const paint = (x, y, draw) => {
  for (let v = y; v < y + 4; v++) for (let u = x; u < x + 4; u++) draw(v * width + u)
}
function noisy(gray, uv, i) {
  for (let p = 0; p < pixels; p++) {
    gray[p] += (p + i) % 3 - 1
    uv[2 * p] += (p + i) % 2
  }
  // A much stronger loader occupies a different cell on every frame pair.
  paint(1, 1, p => { gray[p] = uv[2 * p] = i % 2 ? 245 : 8 })
  if (i === 17) paint(85, 43, p => { gray[p] += 34 })
  if (i >= 25 && i <= 27) paint(55, 31, p => { uv[2 * p + 1] += 37 })
}

test('RC8: late luma and held UV pulses beat continuous noise, use full VFR support and map rotated ROIs', () => {
  const c = clock(seq(55, i => 760 + i * 8 + (i >= 29 ? 180 : 0)))
  const item = scan(c, noisy)
  for (const rotation of [0, 90, -90, 180, -180]) {
    item.main.meta.rotation = rotation
    const rows = episodesOf(item, { limit: 6 })
    for (const [i, x, y, back] of [[17, 85, 43, 18], [25, 55, 31, 28]]) {
      const e = rows.find(e => e.i === i)
      assert.equal(e?.kind, 'pulse')
      assert.ok(e.crop && e.strength > 0 && e.strength <= 1)
      const [left, top, w, h] = region(item.main.meta, e.crop).sourceBox
      assert.ok(left <= x && top <= y && left + w >= x + 4 && top + h >= y + 4)
      assert.deepEqual(e.points, [...new Set([i - 1, i, back - 1, back])])
      assert.deepEqual(episodesOf(item, { span: [at(c, i - 2), at(c, back + 1)] }).find(r => r.i === i), e)
      for (const span of [[at(c, i - 1), at(c, back + 1)], [at(c, 0), at(c, back)], [at(c, i), at(c, c.count)]]) {
        assert.ok(!episodesOf(item, { span }).some(r => r.i === i))
      }
    }
    const i = rows[0].i
    assert.notEqual(episodesOf(item, { returned: new Set([i]), limit: 1 })[0].i, i)
    assert.deepEqual(episodesOf(item, { limit: 6 }), rows)
  }
})

test('RC8: comparable steps to different patches are not a return; a held replacement needs measured quiet time', () => {
  const c = clock([1000, 1010, 1020, 1030, 1100, 1150, 1160])
  const item = scan(c, (gray, uv, i) => {
    if (i >= 2) paint(49, 19, p => { gray[p] = i === 2 ? 156 : 242 })
  })
  const rows = episodesOf(item)
  assert.ok(!rows.some(r => r.kind === 'pulse'))
  const change = scan(c, (gray, uv, i) => { if (i >= 2) paint(25, 19, p => { gray[p] = 195 }) })
  const held = episodesOf(change).find(e => e.kind === 'settle')
  assert.deepEqual(held?.points, [1, 2, 5])
  assert.equal(episodesOf(change, { span: [at(c, 0), at(c, 5)] }).length, 0)
  assert.deepEqual(episodesOf(scan(c, () => {})), [])
  assert.deepEqual(episodesOf({ analysis: {} }), [])
})

const texture = (() => {
  let seed = 431
  return Uint8Array.from({ length: pixels }, () => 50 + ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 25))
})()
const pan = offsets => (gray, uv, i) => {
  const shift = offsets[i]
  for (let p = 0; p < pixels; p++) gray[p] = texture[p - p % width + (width + p % width - shift) % width]
}

test('RC8: two excursions need matching direction, positions and native PTS; stops retain the process', () => {
  const offsets = [0, 2, 4, 6, 4, 2, 0, 2, 4, 6, 4, 2, 0]
  const c = clock(seq(offsets.length, i => 999 + 40 * i))
  const rows = episodesOf(scan(c, pan(offsets)))
  assert.deepEqual(rows.find(e => e.kind === 'cycle')?.points, [0, 3, 6, 9, 12])
  assert.deepEqual(rows.filter(e => e.kind === 'turn').map(e => e.i).sort(), [3, 9])
  const doubled = offsets.flatMap(x => [x, x]), dupClock = clock(seq(doubled.length, i => 990 + i * 20))
  const dup = scan(dupClock, pan(doubled))
  assert.deepEqual(episodesOf(dup).find(e => e.kind === 'cycle')?.points, [1, 6, 12, 18, 24])
  assert.ok(!episodesOf(dup, { span: [at(dupClock, 1), at(dupClock, 25)] }).some(e => e.kind === 'cycle'))
  const irregular = clock(seq(offsets.length, i => 999 + 40 * i + (i > 6 ? 300 : 0)))
  assert.ok(!episodesOf(scan(irregular, pan(offsets))).some(e => e.kind === 'cycle'))
  const stop = episodesOf(scan(c, pan([0, 1, 2, 3, 4, 9, 14, 19, 19, 19, 19, 19, 19])))
  const settled = stop.find(e => e.kind === 'settle')
  assert.deepEqual(settled?.points, [0, 6, 7, 10])
  assert.ok(!stop.some(e => e.kind === 'cycle'))
  const ramp = episodesOf(scan(c, (gray, uv, i) => gray.fill(10 + i * 5)))
  assert.ok(ramp.some(e => e.kind === 'gradual' && e.i > e.first && e.i < e.last && e.points.length >= 4))
})

test('RC8: repeated local returns have an independent cycle lane; retained bytes and query remain bounded', () => {
  const c = clock(seq(1400, i => 701 + 17 * i))
  const item = scan(c, (gray, uv, i) => {
    if (i % 7 === 3) paint(31, 31, p => { gray[p] = 181 })
  })
  const rows = episodesOf(item, { limit: 1000 })
  assert.equal(rows.length, 64)
  assert.ok(rows.some(e => e.kind === 'cycle' && e.crop && e.points.length >= 4))
  assert.ok(rows.some(e => e.first > 1200))
  for (const e of rows) {
    assert.equal(e.points[0], e.first); assert.equal(e.points.at(-1), e.last)
    assert.ok(e.points.includes(e.i))
    assert.deepEqual([...new Set(e.points)].sort((a, b) => a - b), e.points)
  }
  const invalid = createEpisodeIndex(c)
  assert.throws(() => invalid.onCells(2), /Non-contiguous/)
  assert.throws(() => invalid.finish(), /Incomplete/)
})

test('RC8: a small target moves, reverses and stops without moving the background', () => {
  const c = clock(seq(22, i => 700 + 40 * i))
  const item = scan(c, (gray, uv, i) => {
    const x = 15 + Math.max(0, 8 - Math.abs(i - 8)) * 2
    paint(x, 20, p => { gray[p] = 236 })
  })
  const rows = episodesOf(item)
  const turn = rows.find(e => e.kind === 'turn' && e.i === 8)
  assert.ok(turn?.crop, JSON.stringify(rows))
  const [x, y, w, h] = region(item.main.meta, turn.crop).sourceBox
  assert.ok(x <= 31 && x + w >= 35 && y <= 20 && y + h >= 24)
  assert.ok(rows.some(e => e.kind === 'settle' && e.i === 16 && e.points.includes(8)))
  assert.ok(!rows.some(e => e.kind === 'cycle'))
})

test('RC8: a weak new mark inside an already alternating cell need not win absolute amplitude', () => {
  const c = clock(seq(125, i => 1060 + i * 16)), pulses = [19, 51, 92, 115]
  const item = scan(c, (gray, uv, i) => {
    for (let p = 0; p < pixels; ++p) gray[p] += (i + p) % 3 - 1
    for (let k = 0; k < 9; ++k) {
      const offset = (42 + Math.floor(k / 3)) * width + 72 + k % 3
      gray[offset] = i % 2 ? 238 : 48
      if (pulses.includes(i)) gray[offset + 3 * width + 3] += 77
    }
  })
  const rows = episodesOf(item, { limit: 6 })
  assert.ok(pulses.every(i => rows.some(e => e.i === i && e.crop)))
})

const skip = ['ffmpeg', 'ffprobe'].some(name => spawnSync(name, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
test('RC8: worker scans and checks every original PTS, charges packed episodes and preserves all changed pairs', { skip }, async () => {
  const count = 44, raw = Buffer.alloc(pixels * 3 * count, 128)
  for (let i = 0; i < count; ++i) {
    const base = i * pixels * 3
    raw[base] = i % 2 ? 15 : 235
    if (i === 33) paint(73, 43, p => { raw[base + p] += 80 })
  }
  const file = join(root, 'phase.mp4')
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-s', '96x54',
    '-r', '60', '-i', 'pipe:0', '-c:v', 'libx264', '-qp', '0', '-bf', '0', '-threads', '1', file], { input: raw, windowsHide: true })
  const signal = new AbortController().signal
  const { meta, visual } = await inspectClock(file, { kind: 'video', signal, ffprobe: 'ffprobe' })
  const item = { item: 1, kind: 'video', audioState: 'absent', main: { file,
    meta: { ...meta, sourceWidth: visual.width, sourceHeight: visual.height, stream: visual.index } } }
  let held, actual
  await analyzeEdition([item], { rows: [] }, { ff: 'ffmpeg', signal, holdIndex(n) { held = n; return m => { actual = m } } })
  const { video, indexBytes, episodes } = item.analysis
  assert.deepEqual([video.decoded, video.ptsChecked, video.pairs, video.changedPairs], [count, count, count - 1, count - 1])
  assert.ok(episodes instanceof Uint32Array && episodes.byteLength > 0)
  function bytes(o) {
    return ArrayBuffer.isView(o) ? o.buffer.byteLength : o && typeof o === 'object' ? Object.values(o).reduce((s, e) => s + bytes(e), 0) : 0
  }
  assert.equal(indexBytes, bytes(item.analysis))
  assert.equal(actual, indexBytes, 'optional region masks are charged to replay only when retained')
  assert.ok(actual <= held)
  assert.ok(episodesOf(item).some(e => e.i === 33 && e.kind === 'pulse' && e.crop))
})

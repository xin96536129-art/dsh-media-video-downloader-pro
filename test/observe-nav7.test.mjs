import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { root, harness, original, manifest, cleanup } from './observe-harness.mjs'

after(cleanup)
const { hierarchy } = await import('../lib/observe/atlas.mjs')
const { frameAt, pointAt } = await import('../lib/observe/clock.mjs')
const { buildLandmarks, landmarksOf } = await import('../lib/observe/landmarks.mjs')
const { guide, timeline, recordPage, coverage } = await import('../lib/observe/navigate.mjs')
const { region } = await import('../lib/observe/visual.mjs')
const signal = new AbortController().signal

// Exact source masks, not inferred objects. Tile zero varies continuously.
function movie(count, rotation = 0) {
  const c = { count, origin: [0, 25], num: 1, den: 25, first: 0, end: count, runs: [[0, 0, 1]] }
  const meta = { videoClock: c, sourceWidth: 319, sourceHeight: 190, rotation, sar: [1, 1],
    duration: count / 25, videoStart: 0, videoEnd: count / 25 }
  const bits = new Uint8Array((count - 1) * 8)
  const raster = { cols: 10, rows: 6, tile: 32, stride: 8, frames: count, bits }
  const zeros = new Uint8Array(count)
  const motion = { kind: zeros.map(() => 1), dx: zeros, dy: zeros, confidence: zeros, score: zeros, flags: zeros }
  const analysis = { motion, raster, boundaries: [0], video: { changedPairs: count - 1, pairs: count - 1, decoded: count },
    cues: { starts: [], ends: [], markers: [] } }
  function change(i, cell) { bits[(i - 1) * 8 + (cell >> 3)] |= 1 << (cell & 7) }
  for (let i = 1; i < count; i++) change(i, 0)
  function scan() {
    raster.levels = hierarchy(raster)
    analysis.landmarks = buildLandmarks(analysis, c, 0)
    return landmarksOf(analysis.landmarks)
  }
  return { c, meta, motion, raster, analysis, change, scan, item: { item: 1, kind: 'video', main: { meta }, analysis } }
}

test('isolated and two-edge tile hints survive continuous activity elsewhere; every display crop round-trips', async () => {
  for (const angle of [0, 90, -90, -180, 180]) {
    const { item, scan, change, meta, c } = movie(340, angle)
    change(19, 59); change(315, 59)
    change(71, 25); change(72, 25)
    assert.deepEqual(scan().map(e => [e.kind, e.i, e.stop]), [['tileHold', 19, 315], ['tilePair', 71, 72], ['tileHold', 315, 340]])
    const map = await timeline(item, {}, signal, {})
    const point = map.focus.find(e => e.index === 71)
    assert.deepEqual(point.at, [70, 71, 72].map(i => i / 25))
    assert.deepEqual(region(meta, point.crop).sourceBox, [128, 32, 96, 96])
    const hold = map.focus.find(e => e.index === 19)
    assert.deepEqual(hold.at, [18, 19, 314, 315].map(i => i / 25))
    assert.deepEqual(region(meta, hold.crop).sourceBox, [256, 128, 63, 62])
    const at = guide(item).map(t => frameAt(c, t))
    assert.equal(new Set(at).size, 6)
    assert.ok(at.includes(71))
    assert.ok([...at, c.count].every((i, j) => i - (j ? at[j - 1] + 1 : 0) <= c.count / 5))
  }
})

test('zoom re-competes locally, not against a global shortlist; no shoulder or padded box escapes permission', async () => {
  const { item, analysis, motion, scan, change } = movie(300)
  motion.spot = new Uint32Array(300)
  for (let i = 2; i < 299; i += 4) motion.spot[i] = (1 << 31) | (188 << 8) | 95
  change(12, 49); change(62, 19); change(63, 19); change(200, 49)
  scan()
  // Absence in a global proxy list cannot suppress an in-scope tile search.
  delete analysis.landmarks
  const crop = [0.93, 0.72, 0.03, 0.08], span = [0.475, 1.711]
  const map = await timeline(item, { crop, span }, signal, {})
  assert.equal(map.focus.length, 1)
  assert.deepEqual(map.focus[0].span, [0.48, span[1]])
  assert.deepEqual(map.focus[0].at, [span[0], 0.48, 1.68])
  const [x, y, w, h] = map.focus[0].crop
  assert.ok(x >= crop[0] && x + w <= crop[0] + crop[2] && y >= crop[1] && y + h <= crop[1] + crop[3])
  const empty = await timeline(item, { crop, span: [1.711, 2.5] }, signal, {})
  assert.equal(empty.focus, undefined)
  assert.deepEqual(empty.gap.span, [1.711, 2.5])
})

test('dense inputs remain bounded and deterministic, preserve the exact mask and re-rank unseen evidence', async () => {
  const { item, raster, motion, analysis, scan, change } = movie(8192)
  motion.chroma = new Uint16Array(8192)
  motion.spot = new Uint32Array(8192)
  for (let i = 2; i < 8190; i += 6) {
    change(i, 3); change(i, 4); change(i + 1, 4)
    motion.spot[i + 2] = (1 << 31) | (20 << 8) | 144
    motion.chroma[i + 3] = (8 << 8) | 76
    analysis.boundaries.push(i + 4)
  }
  const originalBits = raster.bits.slice(), entries = scan()
  assert.ok(analysis.landmarks.buffer.byteLength <= 8192 && entries.length >= 350)
  assert.deepEqual(scan(), entries)
  assert.deepEqual(raster.bits, originalBits)
  const snapshot = {}, a = await timeline(item, {}, signal, snapshot)
  assert.equal(a.focus.length, 6)
  assert.equal(new Set(a.focus.map(e => e.index)).size, 6)
  assert.ok(a.focus.some(e => e.kind === 'chroma'))
  const frames = a.focus.map(e => ({ index: e.index, item: 1, start: e.at[1], end: (e.index + 1) / 25 }))
  recordPage(snapshot, { chosen: ['frames'], view: {} }, { frames })
  const b = await timeline(item, {}, signal, snapshot)
  assert.ok(b.focus.every(e => !frames.some(f => f.index === e.index)))
})

function planned(item) {
  const c = item.main.meta.videoClock, at = guide(item).map(t => frameAt(c, t))
  assert.equal(new Set(at).size, 6)
  const gaps = [...at, c.count].map((i, k) => pointAt(c, i) - pointAt(c, k ? at[k - 1] + 1 : 0))
  assert.ok(gaps.every(g => g >= 0 && g * 5 <= c.end - c.first))
  return { at, longest: Math.max(...gaps), segments: new Set(at.map(i => item.analysis.boundaries.filter(m => m <= i).length)).size }
}

test('frequent local events cannot buy larger display holes in a dense guide, even across held frames', () => {
  for (const step of [0, 5, 26]) for (const vfr of [false, true]) {
    const { item, analysis, change, motion, scan, meta, c } = movie(2134)
    if (vfr) {
      c.points = Float64Array.from({ length: c.count }, (_, i) => 2 * i + 53 * Math.floor(i / 67))
      c.end = c.points.at(-1) + 2
      meta.videoEnd = meta.duration = c.end / c.den
    }
    motion.spot = new Uint32Array(c.count)
    motion.chroma = new Uint16Array(c.count)
    for (let i = 6; i < c.count - 4; i += 11) {
      change(i, 12); change(i, 27); change(i + 1, 27)
      motion.spot[i + 2] = (1 << (i % 31 ? 30 : 31)) | (250 << 8) | 15
      motion.chroma[i + 3] = (210 << 8) | 130
      if (!(i % 43)) motion.chroma[i + 4] = motion.chroma[i + 3]
    }
    if (step) for (let i = step; i < c.count; i += step) analysis.boundaries.push(i)
    const ordinary = planned(item)
    const entries = scan()
    assert.ok(entries.some(e => e.kind === 'lumaPulse' && e.frequency > 100))
    const result = planned(item)
    assert.deepEqual(planned(item), result)
    assert.equal(result.segments, ordinary.segments)
    assert.ok(result.longest <= ordinary.longest)
    if (!vfr) assert.equal(result.longest, Math.ceil((c.count - 6) / 7))
  }
})

test('a burst clipped to two landmarks is not a rare event; its focused view remains searchable', async () => {
  const { item, scan, motion, c } = movie(3100)
  motion.chroma = new Uint16Array(c.count)
  for (let i = 3; i < 50; i += 4) motion.chroma[i] = (180 << 8) | 75
  motion.chroma[4] = motion.chroma[3]
  const entries = scan()
  assert.deepEqual(entries.map(e => [e.kind, e.frequency, e.rank]), [['chromaPair', 12, 180], ['chroma', 12, 180]])
  assert.equal(planned(item).longest, Math.ceil((c.count - 6) / 7))
  const scoped = await timeline(item, { span: [0.72, 2.04] }, signal, {})
  assert.ok(scoped.focus.some(e => e.index === 19))
})

test('a single native pulse can survive both a saturated score bucket and frequent stronger color flashes', () => {
  for (const start of [1062, 1092]) {
    const { item, c, scan, change, motion } = movie(3009)
    motion.chroma = new Uint16Array(c.count)
    motion.score.fill(1)
    for (let i = 4; i < c.count - 2; i += 6) {
      motion.score[i] = 77
      motion.chroma[i] = (248 << 8) | 22
    }
    change(start, 26); change(start + 1, 26)
    const entries = scan()
    assert.ok(entries.some(e => e.kind === 'tilePair' && e.i === start && e.frequency === 1))
    assert.ok(entries.some(e => e.kind === 'tileDeviation' && e.frequency > 300))
    assert.ok(planned(item).at.includes(start))
  }
})

test('gap minimization and sparse bonuses never displace a feasible one-frame shot', () => {
  const { item, c, analysis, motion, change, scan } = movie(500)
  analysis.boundaries = [0, 174, 175, 335]
  motion.chroma = new Uint16Array(c.count)
  for (let i = 4; i < c.count; i += 9) motion.chroma[i] = (190 << 8) | 32
  for (const i of [17, 112, 294, 380, 482]) { change(i, 15); change(i + 1, 15) }
  scan()
  const result = planned(item)
  assert.equal(result.segments, 4)
  assert.ok(result.at.includes(174))
})

test('equally dense boundaries do not consume all local hints; a short state is measured in ticks, not frame count', () => {
  const { c, analysis, scan, change } = movie(40)
  analysis.boundaries = Array.from({ length: 40 }, (_, i) => i)
  assert.deepEqual(scan(), [])
  c.points = Float64Array.from(analysis.boundaries, i => i * 10 + (i === 14 ? 9 : 0))
  c.end = 400
  assert.deepEqual(scan().map(e => [e.kind, e.i]), [['short', 14]])
  for (let j = 1; j < 60; j++) change(23, j)
  assert.ok(scan().every(e => e.kind === 'short'))
})

test('short source endpoints are real; shrinking a view never manufactures an edit or an invalid reread point', async () => {
  const { item, scan, analysis } = movie(50)
  analysis.boundaries = [0, 1, 49]
  scan()
  const full = await timeline(item, {}, signal, {})
  assert.deepEqual(full.focus.map(e => e.at), [[0, 0.04], [1.92, 1.96]])
  const middle = await timeline(item, { span: [0.04, 1.96] }, signal, {})
  assert.equal(middle.focus, undefined)
  const edge = await timeline(item, { span: [0.01, 1.96] }, signal, {})
  assert.deepEqual(edge.focus[0].at, [0.01, 0.04])
})

test('a closed brief state gives both transitions in one read before its steady tail', async () => {
  const { item, change, scan } = movie(120)
  change(18, 25); change(22, 25)
  scan()
  const [bounded, tail] = (await timeline(item, {}, signal, {})).focus
  assert.deepEqual(bounded.at, [17, 18, 21, 22].map(i => i / 25))
  assert.equal(tail.index, 22)
})

test('a deviation is localizable only in a single continuously active source tile, never by score alone', async () => {
  const { item, change, motion, scan } = movie(80)
  motion.score = new Float32Array(80).fill(0.001)
  assert.deepEqual(scan(), [])
  motion.score[14] += 0.00001
  motion.score[15] += 0.00001
  assert.deepEqual(scan().map(e => [e.i, e.stop, e.kind]), [[14, 16, 'tileDeviation']])
  const full = await timeline(item, {}, signal, {})
  assert.deepEqual(full.focus[0].at, [13 / 25, 14 / 25, 16 / 25])
  for (const view of [{ span: [0.48, 1] }, { span: [0.3, 0.64] }, { crop: [0, 0, 0.4, 0.4] }]) {
    assert.equal((await timeline(item, view, signal, {})).focus, undefined)
  }
  for (let i = 1; i < 80; i++) change(i, 1)
  assert.deepEqual(scan(), [])
})

test('held VFR evidence splits an authorized display gap only once; no invented held-frame start or text', async () => {
  const { item, meta, c, analysis, scan } = movie(9)
  c.points = Float64Array.of(10, 11, 15, 17, 100, 107, 500, 510, 590)
  c.first = 10; c.end = 600
  meta.videoStart = 0.4; meta.videoEnd = 24; meta.duration = 26
  analysis.cues = { starts: [4, 7], ends: [8, 9], markers: [13] }
  scan()
  const snapshot = {}, frame = { item: 1, index: 5, start: 107 / 25, end: 20 }
  recordPage(snapshot, { chosen: ['frames'], view: { preview: true } }, { frames: [frame, frame] })
  const held = await timeline(item, { span: [5, 9], bins: 1 }, signal, snapshot)
  assert.equal(held.gap, undefined)
  assert.deepEqual([held.bins[0].displayed, held.bins[0].returned, held.bins[0].timedRows], [1, 1, 2])
  const map = await timeline(item, { span: [0.5, 25] }, signal, snapshot)
  assert.deepEqual(map.gap, { span: [20, 24], at: 22 })
  assert.equal((await timeline(item, { span: [24, 25] }, signal, snapshot)).gap, undefined)
  assert.equal((await timeline(item, { span: [0, 0.3] }, signal, snapshot)).gap, undefined)
  const at = guide(item).map(t => frameAt(c, t))
  assert.equal(new Set(at).size, 6)
  assert.ok([...at, c.count].every((i, j) => pointAt(c, i) - pointAt(c, j ? at[j - 1] + 1 : 0) <= (c.end - c.first) / 5))
})

test('only approved sound segment pages can record channel and axis together', () => {
  const snapshot = { items: [] }, segment = { item: 1, start: 0, end: 0.25, text: 'not-ledger-content' }
  const view = { audioChannel: 2, audioAxis: 'track' }
  for (const audio of ['levels', 'transcript']) recordPage(snapshot, { chosen: [audio], audio, view }, { [audio]: segment })
  recordPage(snapshot, { chosen: ['timeline'], map: 'timeline', view: {} }, { timeline: segment })
  const { value } = coverage(snapshot)
  assert.deepEqual(value.pages.map(p => [p.audioAxis, p.audioChannel]), [['track', 2], ['track', 2], [undefined, undefined]])
  assert.ok(!JSON.stringify(value).includes(segment.text))
})

test('maximum timeline bins retain clocks, wave support and measurements within the envelope; no cross-span trajectory', async t => {
  const { item, motion, scan, change } = movie(300, -90)
  motion.kind.fill(2)
  for (const key of ['x', 'y', 'dx', 'dy', 'trackDx', 'trackDy', 'localDx', 'localDy', 'scale']) {
    motion[key] = new Float32Array(300).fill(-0.12345)
  }
  motion.start = new Uint32Array(300).fill(1)
  motion.localConfidence = new Uint8Array(300).fill(190)
  for (let i = 10; i < 300; i += 25) change(i, 24)
  scan()
  for (const channels of [8, 32]) {
    const rate = 48000, blockSamples = rate / 50, samples = 12 * rate, stride = 6 + 2 * channels
    const summary = { axis: 'item', aligned: true, origin: [0, rate], timeBase: [1, rate], offset: 0,
      channels, firstPts: 0, endPts: samples, samples, sampleRate: rate, blockSamples, activitySamples: blockSamples,
      start: 0, end: 12, unit: 'dBFS', heard: false }
    const bins = new Float64Array(600 * stride)
    for (let row = 20; row < 600; row += 50) {
      const at = (row * blockSamples + 1) * channels + channels - 1, base = row * stride
      bins.set([blockSamples, at, 0.713, at, 39.82, at], base)
      for (let i = 0; i < channels; i++) bins.set([0.321 + i * 0.01, 0.531 + i * 0.01], base + 6 + 2 * i)
    }
    item.analysis.wave = { summary, bins }
    const result = await timeline(item, { bins: 12, span: [0.02, 11.99] }, signal, {})
    const length = JSON.stringify(result).length
    t.diagnostic(`${channels} channels, 12 bins: ${length} characters`)
    assert.ok(length <= 22000)
    assert.equal(result.bins.length, 12)
    assert.equal(result.audio.length, 12)
    assert.ok(result.audio.every(w => w.rise && w.peak && w.edge && w.change))
    assert.ok(result.bins.every(b => b.motion && !Object.hasOwn(b.motion, 'trackStart') && !Object.hasOwn(b.motion, 'trackDx')))
    assert.ok(result.coincidences?.every(p => p.channel === channels) || result.hintsOmitted)
    assert.ok(!summary.channelDetailsOmitted)
    if (channels > 8) assert.ok(result.audio.every(w => w.channelDetailsOmitted && !w.channelPeakDb))
  }
})

const skip = ['ffmpeg', 'ffprobe'].some(exe => spawnSync(exe, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
const ff = (args, input) => execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', ...args], {
  input, windowsHide: true, maxBuffer: 8 << 20, timeout: 20000,
})
const raw = (file, filter = 'format=rgba') => ff(['-i', Buffer.isBuffer(file) ? 'pipe:0' : file,
  '-vf', filter, '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], Buffer.isBuffer(file) ? file : undefined)

test('authorized local and sound timeline reopens exact source pixels; no label, spurious offset, leaked audio or cue',
  { skip: skip && 'requires FFmpeg and ffprobe' }, async t => {
    const h = await harness()
    t.after(h.stop)
    const count = 25, W = 160, N = W * 96, pixels = Buffer.alloc(count * N * 3, 128)
    for (let y = 35; y < 51; y++) pixels.fill(240, 12 * N * 3 + y * W + 110, 12 * N * 3 + y * W + 124)
    const path = join(root, 'v.mp4'), sound = join(root, 'a.wav')
    ff(['-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-s', '160x96', '-r', '25', '-i', 'pipe:0', '-c:v', 'libx264',
      '-qp', '0', '-bf', '0', '-threads', '1', path], pixels)
    const main = await original('focus', 'v.mp4', await readFile(path))
    const pcm = Buffer.alloc(8000 * 4)
    pcm.writeInt16LE(29000, 3200 * 4 + 2)
    ff(['-f', 's16le', '-ar', '8000', '-ac', '2', '-i', 'pipe:0', '-c:a', 'pcm_s16le', sound], pcm)
    const audio = await original('focus', 'a.wav', await readFile(sound))
    const caption = await original('focus', 'local.srt', Buffer.from('1\n00:00:00,480 --> 00:00:00,520\nNO_PRIVATE_TEXT\n'))
    const source = audioOffset => manifest('focus', { items: [{ kind: 'video', ...main, audio, audioOffset }],
      captions: [{ ...caption, lang: 'en', kind: 'manual' }] })
    const id = await h.ready(await source(0.085))
    const query = { fields: ['timeline'], bins: 12 }
    const approve = h.services.approval.request
    h.services.approval.request = () => 'rejected'
    for (const view of [query, { ...query, audioAxis: 'track' }]) {
      const denied = await h.call({ action: 'read', id, view })
      assert.equal(denied.code, 'APPROVAL_REJECTED')
      assert.doesNotMatch(JSON.stringify(denied), /coincidences|focus|NO_PRIVATE_TEXT/)
    }
    h.services.approval.request = approve
    const ledger = async () => (await h.page(id, { fields: ['coverage'] })).coverage
    assert.deepEqual((await ledger()).pages, [])
    const { timeline: map, version, images } = await h.page(id, query)
    assert.equal(images.length, 0)
    assert.ok(!JSON.stringify(map).includes('NO_PRIVATE_TEXT'))
    const hit = map.focus.find(e => e.index === 12)
    assert.deepEqual(hit.at, [0.44, 0.48, 0.52])
    assert.equal(hit.timedRows, 1)
    const pair = map.coincidences.find(p => p.visualAt === 0.48)
    assert.deepEqual([pair.audioAt, pair.channel], [0.485, 2])
    assert.ok(Math.abs(pair.deltaSeconds - 0.005) < 1e-9)
    assert.equal((await h.page(id, { ...query, span: [0.48, 0.484] })).timeline.coincidences, undefined)
    assert.equal((await h.page(id, { ...query, crop: [0, 0, 0.1, 0.1] })).timeline.coincidences, undefined)
    const track = (await h.page(id, { ...query, audioAxis: 'track' })).timeline
    assert.deepEqual([track.focus, track.gap, track.bins, track.coincidences], [undefined, undefined, undefined, undefined])
    assert.ok(track.audio.some(w => w.peak?.at === 0.4 && w.peak.channel === 2))
    assert.equal((await ledger()).pages.at(-1).audioAxis, 'track')
    const followup = { at: hit.at, crop: hit.crop, clean: true }
    h.services.approval.request = () => 'rejected'
    assert.equal((await h.call({ action: 'read', id, view: followup })).code, 'APPROVAL_REJECTED')
    h.services.approval.request = approve
    assert.equal(h.saved.size, 0)
    assert.equal((await ledger()).acquired[0].returned, 0)
    const page = await h.page(id, followup)
    assert.equal(page.version, version)
    assert.deepEqual(page.frames.map(f => f.index), [11, 12, 13])
    const [x, y, w, height] = page.frames[0].sourceBox
    assert.ok(x <= 110 && y <= 35 && x + w >= 124 && y + height >= 51)
    const decoded = raw(path, `format=rgba,crop=${w}:${height}:${x}:${y}:exact=1`), bytes = w * height * 4
    assert.ok(raw(Buffer.concat(page.images)).equals(decoded.subarray(11 * bytes, 14 * bytes)))
    const delivered = await ledger()
    assert.deepEqual([delivered.acquired[0].returned, delivered.modelReceipt, delivered.interpretation], [3, 'unknown', 'unknown'])
    const separate = await h.ready(await source(undefined))
    const unaligned = (await h.page(separate, query)).timeline
    assert.deepEqual([unaligned.audioAxis, unaligned.coincidences, unaligned.audio, unaligned.sound.peak], ['track', undefined, undefined, undefined])
  })

import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { cleanup } from './observe-harness.mjs'

after(cleanup)
const { prepareText } = await import('../lib/observe/text.mjs')
const { readPage, selectPage } = await import('../lib/observe/views.mjs')
const { frameAt } = await import('../lib/observe/clock.mjs')
const { briefPeaks } = await import('../lib/observe/wave.mjs')
const { recordPage, timeline, changes, guide, coverage } = await import('../lib/observe/navigate.mjs')
const signal = new AbortController().signal
const list = (n, f) => Array.from({ length: n }, (_, i) => f(i))

test('separate short peaks survive one broad bin, without borrowing outside shoulders or asserting sound identity', async () => {
  const bins = new Float64Array(1000)
  const summary = { aligned: true, axis: 'item', firstPts: 0, endPts: 2000, timeBase: [1, 1000], origin: [0, 1000],
    channels: 2, sampleRate: 1000, samples: 2000, blockSamples: 20, activitySamples: 20, start: 0, end: 2, heard: false }
  const wave = { summary, bins }
  function pulse(i, ch, level) {
    bins[i * 10 + 1] = (i * 20 + 5) * 2 + ch
    bins[i * 10 + 6 + 2 * ch] = level * level
    bins[i * 10 + 7 + 2 * ch] = level
  }
  pulse(31, 1, 0.6); pulse(39, 1, 0.8)
  for (let i = 50; i <= 80; i++) pulse(i, 0, i % 2 ? 0.8 : 0.9)
  const item = { item: 1, main: { meta: { duration: 2 } }, analysis: { wave, cues: { starts: [], ends: [], markers: [] } } }
  const t = await timeline(item, { bins: 1 }, signal, {})
  assert.deepEqual(t.briefPeaks.map(p => [p.at, p.channel]), [[0.625, 2], [0.785, 2]])
  assert.equal(t.audio[0].peak.channel, 1)
  const thin = await timeline(item, { bins: 1, compact: true }, signal, {})
  assert.deepEqual(thin.briefPeaks, t.briefPeaks)
  assert.deepEqual(thin.audio[0].peak, t.audio[0].peak)
  assert.equal(thin.audio[0].riseAt, t.audio[0].rise.at)
  assert.ok(thin.compact && !thin.sound.heard && !thin.audio[0].samples && !summary.compact)
  assert.deepEqual(briefPeaks(wave, 0.56, 0.7), t.briefPeaks.slice(0, 1))
  for (const span of [[0, 0.699], [0.561, 0.7], [0.8, 2]]) assert.equal(briefPeaks(wave, ...span), undefined)
  summary.aligned = false
  assert.equal((await timeline(item, {}, signal, {})).briefPeaks, undefined)
  assert.deepEqual((await timeline(item, { audioAxis: 'track' }, signal, {})).briefPeaks, t.briefPeaks)
  summary.blockSamples *= 2
  assert.equal(briefPeaks(wave, 0, 2), undefined)
})

async function pages(s, request) {
  const results = []
  while (request) {
    const page = selectPage(s, request, false)
    const { info, images } = await readPage(s, page, { signal, canImage: false })
    assert.equal(images.length, 0)
    assert.ok(JSON.stringify(info).length < 23000)
    results.push(info)
    assert.ok(results.length < 60)
    request = info.cursor && { action: 'read', view: { cursor: info.cursor } }
  }
  return results
}

test('dense subtitle catalog, gaps, search and source rows paginate independently without dropping a code point', async () => {
  const captions = list(128, i => ({ id: `S${i + 1}`, item: 1, lang: 'a'.repeat(40), kind: 'manual',
    events: [{ start: i / 3, end: i / 3 + 1, text: '证据🪶'.repeat(9) }] }))
  const missing = list(343, i => `embedded-captions:${i + 1}:time-unverified`)
  const text = prepareText({ captions, chapters: [{ start: 0, text: '序' }], body: '🪶'.repeat(2001) })
  const s = { version: '1234567890abcdef', items: [], text, missing,
    captions: captions.map(({ events, ...t }) => ({ ...t, count: events.length })) }
  text.rows.at(-1).source = s.captions.at(-1).source = 'embedded'
  const result = await pages(s, { action: 'read' })
  const cats = result.flatMap(r => r.catalog ?? [])
  assert.deepEqual(cats.flatMap(c => c.missing), missing)
  assert.deepEqual(cats.flatMap(c => c.captions.map(t => t.id)), captions.map(t => t.id))
  assert.deepEqual(cats.map(c => c.captionOffset), [0, 32, 64, 96, 128, 128])
  assert.ok(cats.every(c => c.captionTotal === 128 && c.missingTotal === missing.length))
  const rows = result.flatMap(r => r.text ?? [])
  assert.equal(rows.map(r => r.text).join(''), text.rows.map(r => r.text).join(''))
  assert.equal(rows.find(r => r.field === 'chapters').source, 'accompanying')
  assert.equal(rows.find(r => r.field === 'body').source, 'accompanying')
  assert.equal(rows.at(-1).source, 'embedded')
  assert.equal(rows.at(-2).source, 'accompanying')
  assert.equal(s.captions[0].source, undefined)
  const matches = (await pages(s, { action: 'search', scope: ['captions'], query: '据🪶证' })).flatMap(p => p.text)
  assert.equal(matches.length, 128 * 8)
  assert.deepEqual(matches.map(r => r.hit), list(matches.length, i => i + 1))
  assert.equal(matches.at(-1).source, 'embedded')
  const exact = await pages(s, { action: 'read', view: { refs: [rows[1].ref] } })
  assert.equal(exact[0].text[0].text, '🪶')
})

test('large escaped text can defer behind the catalog but must subsequently make progress', async () => {
  const body = '\u0001'.repeat(2000) + '終'
  const s = { version: '1234567890abcdef', items: [], text: prepareText({ body }),
    captions: list(32, i => ({ id: `S${i + 1}`, lang: 'b'.repeat(40), kind: 'unknown', item: 1, count: 1 })),
    missing: list(64, i => `missing-item-${i}-` + 'c'.repeat(96)) }
  const result = await pages(s, { action: 'read' })
  assert.ok(result[0].catalog && !result[0].text && result[0].cursor)
  assert.equal(result.flatMap(p => p.text ?? []).map(x => x.text).join(''), body)
})

test('oversize gap lists stay complete in catalog, with an explicit pointer in coverage and its continuations', async () => {
  const missing = list(816, i => `embedded-captions:${i + 1}:time-unverified`)
  const s = { version: '1234567890abcdef', items: [], text: prepareText({ body: 'x' }), missing }
  for (let i = 0; i < 11; i++) recordPage(s, { chosen: ['body'], view: {} }, { text: [{ field: 'body', ref: 'P1' }] })
  const parts = (await pages(s, { view: { fields: ['coverage'] } })).map(p => p.coverage)
  assert.ok(parts.length > 1 && parts.every(p => p.missingTotal === missing.length && p.moreMissing === 'catalog'))
  assert.deepEqual(parts.flatMap(p => p.missing), missing.slice(0, 64))
  assert.deepEqual(parts.flatMap(p => p.pages.map(e => e.page)), list(11, i => i + 1))
  assert.deepEqual((await pages(s, { view: { fields: ['catalog'] } })).flatMap(p => p.catalog.missing), missing)
})

function sample() {
  const points = [10, 11, 12, 118, 120, 121, 150, 152, 154, 159, 168, 171]
  const count = points.length, c = { points, count, first: 10, end: 180, origin: [0, 10], num: 1, den: 10 }
  const meta = { videoClock: c, sourceWidth: 64, sourceHeight: 64, rotation: 0, sar: [1, 1], videoStart: 1, videoEnd: 18, duration: 20 }
  const zero = new Uint8Array(count)
  const motion = { kind: zero.map((_, i) => +!!i), score: zero, confidence: zero, dx: zero, dy: zero, flags: zero.slice() }
  const raster = { levels: [], bits: new Uint8Array(count - 1).fill(1), stride: 1, tile: 32, rows: 2, cols: 2, frames: count }
  const analysis = { motion, raster, video: { decoded: count }, boundaries: [0], cues: { starts: [], ends: [], markers: [] } }
  return { item: 1, kind: 'video', main: { meta }, analysis }
}

test('sequences skipped between reads are distinct from long holds; previews and crops do not close them', async () => {
  const item = sample(), s = { items:[item] }, c = item.main.meta.videoClock
  const b = item.analysis.boundaries = new Uint32Array([0, 1, 2, 3, 4, 5, 7, 8, 9, 11])
  const state = until => coverage(s, 0, until).value.acquired[0]
  const send = (indices, preview, crop) => recordPage(s, { view:{ preview }, chosen:['frames'] },
    { frames:indices.map(i => ({ index:i, item:1, areaRef:crop ? 'area' : undefined })) })
  assert.equal(state().segments.run.at.length, 6)
  send([11, 1, 3, 7, 7, 0])
  const initial = state()
  assert.equal(initial.longestWithoutFull.first, 2)
  // Two runs of two segments: 3.2 s beats 1.7 s; neither is the 10.6 s hold.
  assert.deepEqual(initial.segments, { total:10, withAny:5, withFull:5, run:{ first:5, count:2, span:[12,15.2], at:[12,12.1] } })
  send([8], true); send([9], false, true)
  assert.deepEqual(state().segments, { ...initial.segments, withAny:7 })
  for (let i = 0; i < b.length; i++) {
    const run = state().segments.run
    if (!run) break
    const next = run.at.map(t => frameAt(c, t)), seen = state().segments.withFull
    send(next); assert.equal(state().segments.withFull, seen + next.length)
  }
  assert.deepEqual(state().segments, { total:10, withAny:10, withFull:10 })
  assert.deepEqual(state(1), initial)
  assert.ok(state().unreturned > 0)
  item.main.meta.hdr = true
  assert.equal(state(0).segments.run.at, undefined)
})

test('compact keeps locators and complete bins; near-budget families cannot consume a six-frame guide', async () => {
  const item = sample(), s = { items: [item] }, c = item.main.meta.videoClock
  const { view } = selectPage(s, { action: 'read', view: { fields: ['timeline'], compact: true } }, false)
  for (const v of [{ fields: ['timeline'], compact: 1 }, { fields: ['changes'], compact: true }, { compact: false }]) {
    assert.throws(() => selectPage(s, { action: 'read', view: v }, false), { code: 'INVALID_VIEW' })
  }
  const thin = await timeline(item, view, signal, s), all = await timeline(item, {}, signal, s)
  for (const k of ['span', 'fillAt', 'gap', 'focus']) assert.deepEqual(thin[k], all[k])
  assert.deepEqual(thin.bins.map(b => [b.peakAt, b.pairs]), all.bins.map(b => [b.peak?.at, b.pairs]))
  c.count = 700; c.points = list(c.count, i => i + 10); c.end = 710
  item.main.meta.videoEnd = 71
  item.analysis.video.changedPairs = 699
  for (let n = 4; n <= 6; n++) {
    item.analysis.landmarks = Uint32Array.from(list(n, k => [60 + k * 108, 62 + k * 108, 2 << 24, (n << 16) + 129]).flat())
    const at = guide(item).map(t => frameAt(c, t))
    assert.equal(Math.max(...[...at, c.count].map((i, k) => i - (k ? at[k - 1] + 1 : 0))), 100)
  }
})

test('fill suggestions subtract true VFR display spans, not points, partial boxes, audio ends or leads', async () => {
  const item = sample(), snapshot = { items: [item] }, c = item.main.meta.videoClock
  const add = (indices, crop) => recordPage(snapshot, { chosen: ['frames'], view: { preview: true } }, {
    frames: indices.map(i => ({ item: 1, index: i, start: c.points[i] / 10, end: (c.points[i + 1] ?? c.end) / 10,
      ...(crop && { areaRef: 'subset', sourceBox: [0, 0, 32, 32] }) })) })
  add([2, 2], true)
  const crop = [0.1, 0.1, 0.2, 0.2], span = [4, 8]
  assert.equal((await timeline(item, { span, crop }, signal, snapshot)).gap, undefined)
  assert.deepEqual((await timeline(item, { span }, signal, snapshot)).fillAt, [6])
  assert.deepEqual((await timeline(item, { span, crop: [0, 0, 0.6, 0.3] }, signal, snapshot)).fillAt, [6])
  const seen = new Set()
  for (let n = 0; n < 2; n++) {
    const { gap, fillAt } = await timeline(item, {}, signal, snapshot)
    assert.equal(fillAt[0], gap.at)
    assert.equal(fillAt.length, 6)
    const picks = fillAt.map(t => frameAt(c, t))
    for (const i of picks) { assert.ok(i >= 0 && i < c.count && !seen.has(i)); seen.add(i) }
    add(picks)
  }
  assert.equal(seen.size, c.count)
  assert.equal((await timeline(item, {}, signal, snapshot)).fillAt, undefined)
})

test('secondary context flags can be found alone or together without replacing the primary type', async () => {
  const item = sample(), m = item.analysis.motion
  m.flags.set([8, 16, 32, 64], 2); m.kind[5] = 3
  const s = { items: [item] }
  for (const [events, indices] of [[['continuity'], [2]], [['inversion', 'reframe'], [3, 4]], [['impact', 'cut'], [5]], [['reframe', 'cut'], [4, 5]]]) {
    const { view } = selectPage(s, { action: 'read', view: { fields: ['changes'], events } }, false)
    const { value } = await changes(item, view, undefined, { mark: () => 'f' }, { signal })
    assert.deepEqual(value.entries.map(x => x.index), indices)
    assert.ok(value.entries.every(e => e.kind === (e.index === 5 ? 'cut' : 'change')))
  }
})

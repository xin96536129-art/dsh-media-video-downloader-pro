import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, harness, manifest, original, root } from './observe-harness.mjs'

after(cleanup)
const { concordance } = await import('../lib/observe/concordance.mjs')
const { prepareText } = await import('../lib/observe/text.mjs')
const signal = new AbortController().signal
const list = (n, f) => Array.from({ length: n }, (_, i) => f(i))

function fixture() {
  const videoClock = { points: [300, 340, 700, 1000], count: 4, end: 1100, origin: [100, 1000], num: 1, den: 1000 }
  const meta = { videoClock, videoStart: 0.2, videoEnd: 1, duration: 1.1 }
  const wave = { summary: { aligned: true, axis: 'item', offset: 0.1, timeBase: [1, 1000], firstPts: 0, endPts: 1000,
    origin: [0, 1000], start: 0.1, end: 1.1, channels: 1, sampleRate: 1000, samples: 1000, blockSamples: 20,
    unit: 'dBFS' }, bins: new Float64Array(50 * 8) }
  // Distinct adjacent blocks across 0.24. Only the first peak is outside
  // the narrow requested span, though both blocks affect the statistics.
  for (const [n, level] of [[139, 0.5], [140, 1]]) {
    const k = Math.floor(n / 20) * 8
    wave.bins[k + 1] = n
    wave.bins[k + 6] = level ** 2
    wave.bins[k + 7] = level
  }
  const item = { item: 1, kind: 'video', audioState: 'separate', main: { meta },
    analysis: { wave, motion: { kind: [0, 1, 0, 1], score: [0, 1, 0, 2] } } }
  const captions = [
    { id: 'S1', kind: 'auto', lang: 'zh', item: 1, events: [{ start: 0.1, end: 0.24, text: 'before' },
      { start: 0.24, end: 0.6, text: '开' }, { start: 0.25, end: 0.59, text: 'overlap' }, { start: 0.6, end: 0.7, text: 'edge' }] },
    { id: 'S2', item: 1, events: [{ start: 0.18, end: 0.92, text: '关\nCookie: private-value' }] },
    { id: 'S3', item: 2, events: [{ start: 0.15, end: 0.5, text: 'other item' }] },
    { id: 'S4', item: 1, events: [{ start: 0.95, end: 0.96, text: 'not in window' }] },
  ]
  const text = prepareText({ body: 'off clock', title: 'global title', captions, chapters: [
    { start: 0.24, text: 'marker' }, { start: 0.6, text: 'boundary' },
    { start: 0.1, end: 0.75, text: 'across' }, { item: 2, start: 0.24, text: 'other item' }] })
  Object.assign(text.rows.find(r => r.track === 'S2'), { source: 'embedded', stream: 3, codec: 'subrip' })
  const snapshot = { text, captions, items: [item], missing: ['S5:time-unverified', 'item:2:embedded-chapters:failed'] }
  const refs = new Map()
  const nav = { mark(place) {
    const key = JSON.stringify(place)
    if (!refs.has(key)) refs.set(key, `${place.ref ?? 'F'}~${String(refs.size).padStart(16, '0')}`)
    return refs.get(key)
  } }
  const page = (view, offset) => concordance(snapshot, item, view, offset, nav, signal)
  return { item, snapshot, page, nav }
}

test('RC8: point slots preserve user order, half-open clocks, conflicting sources and real block edges', async () => {
  const { page } = fixture()
  const at = [0.239999, 0.24, 0.59, 0.24, 0.6, 0.099, 0.15, 1]
  const { value: v, next } = await page({ at })
  assert.equal(next, undefined)
  assert.equal(v.moreText, false)
  assert.deepEqual(v.windows.map(w => w.at), at)
  assert.deepEqual(v.windows.map(w => w.chapters), [1, 2, 1, 2, 2, 0, 1, 0])
  assert.deepEqual(v.windows.map(w => w.captions), [2, 2, 2, 2, 2, 0, 1, 0])
  assert.deepEqual(v.windows.map(w => w.visual.index), [0, 1, 1, 1, 2, undefined, undefined, undefined])
  assert.equal(v.windows[7].visual.gap, 'outside-display')
  assert.equal(v.windows[5].audio.gap, 'outside-audio')
  assert.deepEqual(v.windows.slice(0, 2).map(w => [w.audio.support, w.audio.peakDb]), [[[0.22, 0.24], -6.021], [[0.24, 0.26], 0]])
  assert.equal(v.windows[1].visual.ref, v.windows[2].visual.ref)
  assert.deepEqual(v.text.find(r => r.text === 'marker').slots, [2, 4])
  assert.deepEqual(v.text.find(r => r.text === '开').slots, [2, 3, 4])
  assert.equal(v.text.find(r => r.text === '开').kind, 'auto')
  assert.ok(v.text.every(r => r.beforeSeconds == null && r.afterSeconds == null))
  const embedded = v.text.find(r => r.source === 'embedded')
  assert.ok(embedded.redacted && embedded.stream === 3 && embedded.text.startsWith('关'))
  assert.deepEqual(v.captionHits, { S1: 3, S2: 1, S4: 0 })
  assert.deepEqual(v.editionGaps, ['S5:time-unverified'])
  assert.equal(v.text.length, v.matchedRows)
  assert.doesNotMatch(JSON.stringify(v), /private-|off clock|global title|other item|not in window|item:2|overlap/)
})

test('RC8: spans include held frames and overlapping cues, exclude end markers and never borrow a future frame', async () => {
  const { page } = fixture()
  const { value: v } = await page({ span: [0.239999, 0.6] })
  const [{ visual, audio }] = v.windows
  assert.deepEqual([visual.displayed, visual.pairs, visual.changed, visual.peakIndex], [2, 1, 1, 1])
  assert.deepEqual(visual.anchors.map(f => [f.start, f.end, f.pts]), [[0.2, 0.24, 300], [0.24, 0.6, 340]])
  assert.deepEqual(audio.support, [0.22, 0.6])
  assert.deepEqual(audio.peak, { at: 0.24, channel: 1 })
  assert.equal(v.text.find(r => r.text === 'before').frameRef, visual.anchors[0].ref)
  assert.equal(v.text.find(r => r.text === 'before').frameStart, 0.2)
  assert.equal(v.text.find(r => r.text === 'overlap').frameRef, visual.anchors[1].ref)
  assert.deepEqual(v.text.filter(r => r.field === 'chapters').map(r => r.text), ['marker', 'across'])
  assert.equal(v.text.some(r => r.text === 'edge'), false)
  const lead = (await page({ span: [0.1, 0.19] })).value
  assert.equal(lead.windows[0].visual.gap, 'outside-display')
  assert.ok(lead.text.length && lead.text.every(r => !r.frameRef))
  const held = (await page({ span: [0.3, 0.31] })).value.windows[0].visual
  assert.deepEqual([held.displayed, held.changed, held.pairs, held.anchors.length], [1, 0, 0, 1])
  const partial = (await page({ span: [0, 1.1] })).value.windows[0]
  assert.ok(partial.visual.partial && partial.audio.partial)
  assert.deepEqual([partial.visual.span, partial.audio.span], [[0.2, 1], [0.1, 1.1]])
})

test('RC8: unaligned, absent, unavailable and not-in-window are different gaps; no synthetic matches', async () => {
  const { page, item, snapshot } = fixture()
  item.analysis.wave.summary.aligned = false
  item.main.meta.hdr = true
  const { value: v } = await page({ span: [0.93, 0.94] })
  assert.equal(v.sound.gap, 'sync-unverified')
  assert.equal(v.windows[0].audio, undefined)
  assert.equal(v.framesUnavailable, 'unsupported-hdr')
  assert.equal(v.windows[0].visual.anchors[0].ref, undefined)
  assert.deepEqual(v.noRows, [])
  assert.equal(v.matchedRows, 0)
  delete item.analysis.wave
  item.audioState = 'absent'
  snapshot.text = prepareText({})
  snapshot.captions = []
  const absent = (await page({ at: [0] })).value
  assert.deepEqual(absent.noRows, ['chapters', 'captions'])
  assert.equal(absent.sound.gap, 'no-track')
  item.kind = 'image'
  item.main.meta = {}
  delete item.analysis
  snapshot.text = prepareText({ title: '作品', body: '甲\n乙', chapters: [{ start: 0, text: 'not a picture label' }] })
  const image = (await page({})).value
  assert.equal(image.textScope, 'work-untimed')
  assert.ok(image.imageRef && !image.windows && !image.sound)
  assert.deepEqual(image.text.map(r => r.text), ['作品', '甲\n', '乙'])
})

test('RC8: 32 slots × 128 tracks paginate and replay without losing escapes, Unicode points or gap counts', async () => {
  const { page, snapshot, nav, item } = fixture()
  snapshot.captions = list(128, i => ({ id: `S${100000000 + i}`, item: 1, lang: 'a'.repeat(40),
    events: [{ start: 0.1, end: 0.8, text: i ? `🪶${i}` : '\x01'.repeat(4200) + '🪶终' }] }))
  snapshot.text = prepareText(snapshot)
  snapshot.missing = list(80, i => `item:1:embedded-captions:${i}:unsupported`)
  const view = { at: list(32, n => 0.3 + n / 731) }
  let offset, joined = '', calls = 0
  do {
    const { value, next } = await page(view, offset)
    assert.ok(JSON.stringify(value).length <= 22000 && value.text.length)
    assert.equal(value.moreText, next != null)
    assert.equal(value.moreGapsInCatalog, 68)
    assert.ok(value.windows.every(w => w.captions === 128))
    assert.equal(value.matchedRows, 128)
    assert.equal(value.offset, [...joined].length)
    assert.ok(value.text.every(r => r.slots.length === 32))
    joined += value.text.map(r => r.text).join('')
    if (calls === 1) assert.deepEqual((await page(view, offset)).value, value)
    offset = next
    assert.ok(++calls < 24)
  } while (offset != null)
  assert.equal(joined, snapshot.captions.map(t => t.events[0].text).join(''))
  await assert.rejects(concordance(snapshot, item, view, 0, nav, AbortSignal.abort()), { name: 'AbortError' })
})

const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0)
test('RC8: tool consent, source provenance, same-edition replay, text continuations, image and audio-only scope',
  { skip: missing && 'FFmpeg and ffprobe required' }, async t => {
    const h = await harness()
    t.after(h.stop)
    const encode = async (file, args, input) => {
      const path = join(root, file)
      execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args, path], { windowsHide: true, timeout: 15000, input })
      return original('join', file, await readFile(path))
    }
    const video = await encode('v.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=96x64:r=25:d=1', '-f', 'lavfi', '-i',
      'aevalsrc=if(eq(n\\,2080)\\,0.5\\,0):s=8000:d=1', '-f', 'srt', '-i', 'pipe:0', '-map', '0:v', '-map', '1:a',
      '-map', '2:s', '-c:v', 'mpeg4', '-bf', '0', '-threads', '1', '-c:a', 'aac', '-c:s', 'mov_text'],
      '1\n00:00:00,200 --> 00:00:00,500\n关\n')
    const image = await encode('i.png', ['-f', 'lavfi', '-i', 'color=red:s=32x32', '-frames:v', '1', '-update', '1'])
    const audio = await encode('a.flac', ['-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono:d=1', '-c:a', 'flac'])
    const add = (name, data) => original('join', name, data)
    const fields = ['concordance'], body = '🪶'.repeat(2001) + '终'
    const source = await manifest('join', { body, title: '不对时的标题', items: [
      { kind: 'video', ...video }, { kind: 'image', ...image }, { kind: 'audio', ...audio }],
    chapters: [{ start: 0.25, text: '标记' }], captions: [
      { ...await add('side.srt', '1\n00:00:00,200 --> 00:00:00,500\n开\n'), kind: 'manual' },
      { ...await add('bad.srt', '1\n00:00:01,200 --> 00:00:01,500\n不可对时\n') }] })
    const id = await h.ready(source), read = view => h.call({ action: 'read', id, view })
    const before = h.approvals.length
    for (const view of [{ at: [0.25] }, { items: [1] }, { items: [2], at: [0] }, { items: [1], at: [2] },
      { items: [1], at: [0.2], fields: [...fields, 'frames'] }, { items: [1], at: [0.2], preview: true }]) {
      assert.ok(['AMBIGUOUS_ITEM', 'INVALID_VIEW'].includes((await read({ fields, ...view })).code))
    }
    assert.equal(h.approvals.length, before)
    const ask = h.services.approval.request
    h.services.approval.request = () => 'rejected'
    const query = { fields, items: [1], at: [0.25, 0.5] }
    assert.equal((await read(query)).code, 'APPROVAL_REJECTED')
    h.services.approval.request = ask
    h.agent.options.model = 'text'
    const { concordance: v, images, version } = await h.page(id, query)
    assert.match(h.approvals.at(-1), /0\.25,0\.5/)
    assert.match(h.approvals.at(-1), /字幕.*章节/)
    assert.equal(images.length, 0)
    assert.equal(v.windows[0].visual.index, 6)
    assert.deepEqual(v.windows.map(w => w.captions), [2, 0], v.editionGaps.join(' '))
    assert.deepEqual(v.text.map(r => [r.text, r.source]), [['标记', 'accompanying'], ['开', 'accompanying'], ['关', 'embedded']])
    assert.ok(v.editionGaps.includes('S2:time-unverified'))
    assert.doesNotMatch(JSON.stringify(v), /不可对时|不对时的标题|🪶/)
    const { coverage } = await h.page(id, { fields: ['coverage'] })
    assert.equal(coverage.acquired[0].returned, 0)
    assert.deepEqual(coverage.pages[0].textRefs, v.text.map(r => r.ref))
    assert.equal((await read({ refs: [v.windows[0].visual.ref] })).code, 'DELIVERY_UNSUPPORTED')
    h.agent.options.model = 'image'
    const f = await h.page(id, { refs: [v.windows[0].visual.ref] })
    assert.deepEqual([f.version, f.frames[0].index, f.frames[0].pts], [version, 6, v.windows[0].visual.pts])
    const r = await h.page(id, { refs: [v.text[2].ref] })
    assert.equal(r.text[0].text, '关')
    const a = (await h.page(id, { fields, items: [3], span: [0, 1] })).concordance
    assert.ok(a.sound.aligned && a.windows[0].audio.samples === 8000 && !a.windows[0].visual)
    const first = await h.page(id, { fields, items: [2] })
    assert.ok(first.cursor && first.concordance.moreText)
    const second = await h.page(id, { cursor: first.cursor }), third = await h.page(id, { cursor: second.cursor })
    assert.equal([second, third].map(p => p.concordance.text[0].text).join(''), body)
    assert.equal((await h.page(id, { refs: [third.concordance.text[0].ref] })).text[0].text, '🪶终')
    assert.equal((await h.page(id, { refs: [first.concordance.imageRef] })).frames[0].item, 2)
    const other = await h.ready(source)
    for (const view of [{ refs: [v.text[2].ref] }, { refs: [v.windows[0].visual.ref] }, { cursor: first.cursor }]) {
      assert.equal((await h.call({ action: 'read', id: other, view })).code, view.refs ? 'INVALID_REF' : 'INVALID_CURSOR')
    }
    await h.call({ action: 'release', id })
    assert.equal((await read(query)).code, 'NOT_FOUND')
  })

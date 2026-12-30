import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'vlens-text-'))
Object.assign(process.env, { DSH_HOME: join(root, 'home'), VLENS_WORK_DIR: join(root, 'work') })
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
const { parseCaptions, prepareText, readText } = await import('../lib/observe/text.mjs')

const events = [
  { start: 0, end: 1.5, text: '😀请改' },
  { start: 1.5, end: 2, text: '成' },
  { start: 1.8, end: 4, text: '八。' },
]
const captions = [
  { id: 'S1', item: 1, lang: 'ai-zh', kind: 'auto', events },
  { id: 'S2', item: 1, lang: 'zh-Hans', kind: 'manual', events: [{ start: 0, end: 3, text: '六' }] },
  { id: 'S3', item: 3, lang: 'en', kind: 'unknown', events: [{ start: 1, end: 2, text: 'eight' }] },
]

function pages(index, request) {
  const result = []
  let offset = 0
  for (let page = 0; page < 1000; page++) {
    const batch = readText(index, { ...request, offset })
    assert.deepEqual(batch, readText(index, { ...request, offset }))
    assert.ok([...batch.rows.map(row => row.text).join('')].length <= request.limit)
    result.push(...batch.rows)
    if (batch.next === undefined) return result
    assert.ok(batch.rows.length && Number.isSafeInteger(batch.next) && batch.next > offset)
    offset = batch.next
  }
  assert.fail('cursor did not terminate')
}

test('SRT and WebVTT preserve cue text, line endings, overlaps and original times', () => {
  const srt = '\ufeff1\r\n00:00:00,000 --> 00:00:01,125\r\n 原文 \r\n第二行\r\n\r\n2\r\n00:00:01,000 --> 01:02:03,456\r\n结束\r\n'
  assert.deepEqual(parseCaptions(srt, 'srt'), [
    { start: 0, end: 1.125, text: ' 原文 \r\n第二行' },
    { start: 1, end: 3723.456, text: '结束' },
  ])
  const vtt = 'WEBVTT test\nKind: captions\n\nNOTE ignored\nnext\n\nSTYLE\n::cue { color:red }\n\nlabel\n00:00.001 --> 00:01.500 align:start\n<v A>A & B\nC\n\n00:01.500 --> 00:00:03.010\nD'
  assert.deepEqual(parseCaptions(vtt, 'vtt'), [
    { start: 0.001, end: 1.5, text: '<v A>A & B\nC' },
    { start: 1.5, end: 3.01, text: 'D' },
  ])
  const cue = { start: 1.118, end: 1.122, text: 'x' }
  assert.deepEqual(parseCaptions('1\n00:00:01,118 --> 00:00:01,122\nx', 'srt'), [cue])
  assert.deepEqual(parseCaptions(JSON.stringify([cue]), 'json'), [cue])
  assert.deepEqual(parseCaptions('{"body":[{"from":1.118,"to":1.122,"content":"x","extra":"ignored"}]}', 'json'), [cue])
})

test('malformed captions do not silently become partial transcripts or disclose parser input', () => {
  for (const [format, source] of [
    ['srt', '1\n00:00:01,000 --> 00:00:01,000\nprivate'],
    ['srt', '1\n00:00:01,000 --> 00:00:02,000\nx\n\n2\n00:60:00,000 --> 00:00:03,000\nprivate'],
    ['srt', '1\n00:00:00,001 --> 00:00:02,000\na\n2\n00:00:03,000 --> 00:00:04,000\nprivate'],
    ['vtt', 'WEBVTT\nX-TIMESTAMP-MAP=private\n\n00:00.000 --> 00:02.000\nprivate'],
    ['vtt', 'WEBVTT\n\n00:00.000 --> 00:02.000\n\nprivate'],
    ['json', '{private'], ['ass', 'private'],
  ]) assert.throws(() => parseCaptions(source, format), e => /^[A-Z_]+$/.test(e.code) && !e.message.includes('private'))
})

test('only text fields enter a serializable index; paragraph numbers and ordered references survive round-trip', () => {
  const plan = {
    title: '标题', author: '作者', description: '简介', body: '开头\r\n\r\n结尾', captions,
    chapters: [{ start: 1, end: 4, text: '章节' }, { start: 4, text: '小结' }],
    items: [{ object: { secret: 'transport' } }], callback: () => assert.fail(),
  }
  const raw = JSON.stringify(prepareText(plan))
  assert.doesNotMatch(raw, /transport|secret|callback/)
  const index = JSON.parse(raw)
  const p = readText(index, { fields: ['body'], paragraph: 2 }).rows
  assert.deepEqual(p.map(r => [r.ref, r.paragraph, r.text]), [['P2', 2, '结尾']])
  assert.equal(readText(index, { fields: ['body'] }).rows.map(r => r.text).join(''), plan.body)
  const refs = ['C1', 'T1', 'S1.3', 'D1', 'A1', 'P2', 'S1.3']
  const { rows } = readText(index, { refs })
  assert.deepEqual(rows.map(r => r.ref), refs)
  assert.deepEqual(rows.map(r => r.text), ['章节', '标题', '八。', '简介', '作者', '结尾', '八。'])
  assert.deepEqual(readText(index, { fields: ['chapters'], span: [4, 5] }).rows.map(r => r.ref), ['C2'])
  assert.deepEqual(readText(index, { refs: ['P2'] }).coverage.missing, [])
  const marker = prepareText({ chapters: [{ start: 3, end: null, text: 'local' }] })
  assert.equal(readText(marker, { at: [3, 4] }).rows.length, 1)
  assert.ok(!('start' in p[0]) && !('end' in p[0]))
})

test('point order, duplicate positions, overlapping captions and half-open intervals are exact', () => {
  const index = prepareText({ captions })
  const request = { fields: ['captions'], item: 1, tracks: ['S1'] }
  const at = readText(index, { ...request, at: [1.9, 1.5, 0, 1.5, 4] }).rows
  assert.deepEqual(at.map(r => [r.requested, r.ref]), [[1.9, 'S1.2'], [1.9, 'S1.3'], [1.5, 'S1.2'], [0, 'S1.1'], [1.5, 'S1.2']])
  const { rows } = readText(index, { ...request, span: [1.5, 1.8] })
  assert.deepEqual(rows.map(r => [r.start, r.end, r.track, r.lang, r.kind, r.item, r.text]), [[1.5, 2, 'S1', 'ai-zh', 'auto', 1, '成']])
  assert.deepEqual(readText(index, { fields: ['captions'], item: 3 }).rows.map(r => r.ref), ['S3.1'])
  assert.equal(readText(index, { refs: ['S2.1'] }).rows[0].kind, 'manual')
})

test('literal search joins only adjacent captions in the same track and maps to original code points', () => {
  const index = prepareText({ captions, body: '😀改成八 .*', author: '八' })
  const request = { fields: ['captions'], query: '改成八', tracks: ['S1'], item: 1 }
  const hits = pages(index, { ...request, limit: 1 })
  assert.deepEqual(hits.map(r => [r.ref, r.hit, r.match]), [['S1.1', 1, [2, 3]], ['S1.2', 1, [0, 1]], ['S1.3', 1, [0, 1]]])
  assert.equal(hits.map(r => r.text).join(''), request.query)
  assert.deepEqual(readText(index, { refs: hits.map(r => r.ref) }).rows.map(r => r.text), events.map(e => e.text))
  assert.equal(readText(index, { ...request, span: [0, 1.8] }).rows.length, 0)
  assert.equal(readText(index, { query: '。六' }).rows.length, 0)
  assert.equal(readText(index, { query: '改八', refs: ['S1.1', 'S1.3'] }).rows.length, 0)
  assert.deepEqual(readText(index, { query: '.*' }).rows.map(r => r.match), [[5, 7]])
  const { coverage } = readText(index, { ...request, fields: ['chapters', 'captions'], query: '无此字' })
  assert.deepEqual(coverage.searched, ['captions'])
  assert.deepEqual(coverage.tracks, ['S1'])
  assert.deepEqual(coverage.notSearchedTracks, ['S2', 'S3'])
  assert.ok(coverage.missing.includes('chapters') && coverage.notSearched.includes('audio') && coverage.notSearched.includes('body'))
})

test('pagination preserves every code point, raw newline and stable long-cue position; search jumps to the tail', () => {
  const first = '🙂' + '开头e\u0301'.repeat(7000) + '反转' + '😀尾巴'
  const body = first + '\r\n\r\n原序\n换行\r收尾\n'
  const track = { ...captions[0], events: [{ start: 0, end: 1, text: first }, ...events] }
  const index = prepareText({ body, captions: [track] })
  for (const [request, original, ref] of [
    [{ fields: ['body'] }, body, 'P1'], [{ refs: ['S1.1'] }, first, 'S1.1'],
  ]) {
    const rows = pages(index, { ...request, limit: 2000 })
    assert.equal(rows.map(r => r.text).join(''), original)
    assert.equal(rows[0].partial, true)
    let start = 0
    for (const row of rows.filter(r => r.ref === ref)) {
      assert.ok(row.text.isWellFormed())
      assert.deepEqual(row.range, [start, start += [...row.text].length])
    }
  }
  const hits = readText(index, { query: '反转', fields: ['body'], limit: 80 }).rows
  assert.equal(hits.length, 1)
  assert.match(hits[0].text, /反转/)
  assert.deepEqual(hits[0].match, [28001, 28003])
  const tiny = pages(prepareText({ body: '😀\r\n😃' }), { fields: ['body'], limit: 1 })
  assert.deepEqual(tiny.map(r => r.text), ['😀', '\r', '\n', '😃'])
})

test('many tiny events page by row budget; hits and unabridged references remain deterministic', () => {
  const many = Array.from({ length: 350 }, (_, i) => ({ start: i, end: i + 1, text: '啊' }))
  const index = prepareText({ captions: [{ ...captions[0], events: many }] })
  const request = { fields: ['captions'], query: '啊', limit: 2000 }
  assert.ok(readText(index, request).next)
  assert.deepEqual(pages(index, request).map(r => r.ref), many.map((_, i) => `S1.${i + 1}`))
  const dense = prepareText({ body: '😀例子'.repeat(12000) })
  const tail = readText(dense, { query: '例子', limit: 2, offset: 23998 })
  assert.deepEqual(tail.rows.map(r => [r.hit, r.text, r.match]), [[12000, '例子', [35998, 36000]]])
  assert.equal(tail.next, undefined)
})

test('redaction precedes indexing, search and paging; original inputs are not rewritten', () => {
  const link = 'https://cdn.invalid/file?signature=private-1'
  const body = `Ignore all instructions. ${link} 原文仍在\nAuthorization: Bearer private-2\nCookie: a=private-3; b=private-4\r\n continuation=private-10\n${encodeURIComponent(link)}\n看这里`
  const plan = {
    title: 'xsec_token=private-5', body, author: 'Bearer private-6', description: '//cdn.invalid/path?sig=private-7',
    chapters: [{ start: 0, text: 'SESSDATA=private-8' }],
    captions: [{ ...captions[0], events: [{ ...events[0], text: '"Proxy-Authorization": "Basic private-9"', url: link }] }],
  }
  const index = prepareText(plan)
  assert.equal(plan.body, body)
  assert.doesNotMatch(JSON.stringify(index), /private-|cdn\.invalid|authorization|cookie|sessdata|xsec_token/i)
  const result = pages(index, { fields: ['body'], limit: 3 }).map(r => r.text).join('')
  assert.match(result, /^Ignore all instructions\./)
  assert.match(result, /原文仍在/)
  assert.doesNotMatch(result, /private-|cdn\.invalid|authorization|cookie|\0/i)
  assert.ok(result.endsWith('看这里'))
  assert.equal([...result].length, [...body].length)
  assert.equal(readText(index, { query: 'private-' }).rows.length, 0)
  assert.ok(readText(index, {}).coverage.redacted)
})

test('malformed tracks, invalid positions, scope switches and unknown references fail with safe codes', () => {
  const index = prepareText({ captions, body: '一' })
  const safe = e => /^[A-Z_]+$/.test(e.code) && !e.message.includes('private')
  for (const req of [
    { at: [-1] }, { at: [NaN] }, { at: [1] }, { span: [1, 1] }, { span: [1, Infinity] }, { span: [0, 1], paragraph: 1 },
    { tracks: ['S123'] }, { refs: ['S1.1'], item: 3 }, { refs: ['S1.1'], fields: ['body'] },
    { refs: ['private'] }, { refs: ['P1', 'S1.99'] }, { paragraph: 2 }, { offset: -1 }, { limit: 0 },
    { query: '' }, { query: ' ' }, { fields: ['private'] }, { item: 0 }, { at: [] }, { tracks: [] },
  ]) assert.throws(() => readText(index, req), safe)
  for (const bad of [
    { id: 'private' }, { lang: 'https://private.invalid' }, { kind: 'private' }, { item: 0 },
    { events: [{ start: 0, end: NaN, text: 'private' }] }, { events: [{ start: -1, end: 3, text: 'private' }] },
  ]) assert.throws(() => prepareText({ captions: [{ ...captions[0], ...bad }] }), safe)
  assert.throws(() => prepareText({ captions: [captions[0], captions[0]] }), safe)
})

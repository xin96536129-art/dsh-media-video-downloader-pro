import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, harness, manifest, original, root } from './observe-harness.mjs'

after(cleanup)
const { inspectClock } = await import('../lib/observe/clock.mjs')
const { collectEmbedded } = await import('../lib/observe/embedded.mjs')
const { prepareText, readText } = await import('../lib/observe/text.mjs')
const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0)
const run = (name, fn) => test(name, { skip: missing && 'FFmpeg/ffprobe required' }, fn)
const options = { ffprobe: 'ffprobe', signal: new AbortController().signal }
const srt = '1\n00:00:00,101 --> 00:00:00,307\n甲行 ✈\nsecond <b>styled!</b>\n\n2\n00:00:00,499 --> 00:00:00,807\n乙行\n'

async function fixture(name, tracks, extra = []) {
  const file = join(root, name), audio = name.endsWith('.mka')
  const args = ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', audio ? 'anullsrc=r=8000:cl=mono:d=1' : 'testsrc2=s=96x64:r=5:d=1']
  const map = ['-map', audio ? '0:a' : '0:v']
  for (const [i, text] of tracks.entries()) {
    const source = file + i + (text.startsWith('WEBVTT') ? '.vtt' : '.srt')
    await writeFile(source, text)
    args.push('-i', source)
    map.push('-map', `${i + 1}:s`)
  }
  const meta = file + '.ffmeta'
  await writeFile(meta, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=400\ntitle=题记\n' +
    '[CHAPTER]\nTIMEBASE=1/1000\nSTART=400\nEND=1000\ntitle=正文\n')
  execFileSync('ffmpeg', [...args, '-i', meta, ...map, '-map_chapters', String(tracks.length + 1),
    ...(audio ? ['-c:a', 'pcm_s16le'] : ['-c:v', 'mpeg4', '-bf', '0']), '-threads', '1', '-c:s', name.endsWith('.mp4') ? 'mov_text' : 'copy',
    '-metadata:s:s:0', 'language=zho', ...extra, file], { windowsHide: true, timeout: 15000 })
  return file
}

async function inspect(file) {
  const { meta } = await inspectClock(file, { ...options, kind: file.endsWith('.mka') ? 'audio' : 'video', verifyInRaster: true })
  return { item: 1, main: { file, meta } }
}

run('real ingest: preserve sidecar IDs, tx3g boundaries, original SubRip markup and chapter markers', async t => {
  const h = await harness()
  t.after(h.stop)
  const items = []
  for (const name of ['style.mp4', 'plain.mkv']) {
    const bytes = await readFile(await fixture(name, [srt]))
    items.push({ kind: 'video', ...await original('embedded', name, bytes) })
  }
  const side = await original('embedded', 'manual.srt', '1\n00:00:00,101 --> 00:00:00,200\n旁轨\n')
  const id = await h.ready(await manifest('embedded', { items, captions: [{ ...side, kind: 'manual' }] }))
  const { catalog, text } = await h.page(id, { fields: ['catalog', 'captions', 'chapters'] })
  assert.deepEqual(catalog.captions.map(c => [c.id, c.kind]), [['S1', 'manual'], ['S2', 'unknown'], ['S3', 'unknown']])
  assert.deepEqual(catalog.captions.slice(1).map(c => [c.item, c.source, c.stream, c.lang, c.count]),
    [[1, 'embedded', 1, 'zho', 2], [2, 'embedded', 1, 'zho', 2]])
  assert.deepEqual(text.filter(r => r.field === 'chapters').map(r => [r.item, r.start, r.end, r.text]),
    [1, 2].flatMap(i => [[i, 0, undefined, '题记'], [i, 0.4, undefined, '正文']]))
  assert.deepEqual(text.filter(r => r.track).map(r => [r.start, r.end, r.text]), [[0.101, 0.2, '旁轨'],
    [0.101, 0.307, '甲行 ✈\nsecond styled!'], [0.499, 0.807, '乙行'],
    [0.101, 0.307, '甲行 ✈\nsecond <b>styled!</b>'], [0.499, 0.807, '乙行']])
})

run('shifted WebVTT: use packet ticks, not subtitle origin, settings, inline timing or guessed chapter offsets', async () => {
  const vtt = 'WEBVTT\n\nprivate-id\n00:00.101 --> 00:00.307 align:right\n甲<00:00.200>乙\nCookie: private-value\nhttps://example.invalid/private-link\n'
  const item = await inspect(await fixture('shift.mkv', [vtt], ['-output_ts_offset', '1.25', '-metadata:s:s:0', 'language=private-lang']))
  assert.deepEqual(item.main.meta.videoClock.origin, [1250, 1000])
  const result = await collectEmbedded([item], { captions: [{ id: 'S1' }], missing: ['S2:failed'] }, options)
  assert.deepEqual(result.missing, ['item:1:embedded-chapters:time-unverified'])
  const [track] = result.captions
  assert.deepEqual([track.id, track.codec, track.lang], ['S3', 'webvtt', 'und'])
  const index = prepareText(result), page = readText(index, { at: [0.101, 0.307] })
  assert.deepEqual(page.rows.map(r => [r.start, r.end, r.requested]), [[0.101, 0.307, 0.101]])
  assert.equal(readText(index, { query: '乙' }).rows[0].vttActivation, undefined)
  assert.equal(page.coverage.redacted, true)
  assert.doesNotMatch(JSON.stringify([index, page, result.missing]), /private-|example\.invalid|align:right/)
})

run('reject the entire malformed, impossible or unsupported track; retain valid siblings and no diagnostics', async () => {
  const file = await fixture('mix.mkv', [srt, srt.replace('乙行', 'BAD_UTF8'), srt.replace('00,807', '01,807'), srt],
    ['-c:s:3', 'ass', '-write_crc32', '0'])
  const bytes = await readFile(file), at = bytes.indexOf('BAD_UTF8')
  assert.ok(at > 0)
  bytes[at] = 0xff
  await writeFile(file, bytes)
  const item = await inspect(file)
  const result = await collectEmbedded([item], {}, options)
  assert.deepEqual(result.captions.map(t => t.stream), [1])
  assert.deepEqual(result.missing, ['item:1:embedded-captions:2:unverified', 'item:1:embedded-captions:3:time-unverified',
    'item:1:embedded-captions:4:unsupported'])
  item.main.meta.subtitlePackets[1]++
  assert.equal((await collectEmbedded([item], {}, options)).captions.length, 0)
})

run('a broken tx3g length never becomes a truncated caption; chapter-only reads still mask private links', async () => {
  const file = await fixture('broken.mp4', [srt])
  const bytes = await readFile(file), at = bytes.indexOf('乙行')
  assert.ok(at > 2)
  bytes.writeUInt16BE(42, at - 2)
  await writeFile(file, bytes)
  const result = await collectEmbedded([await inspect(file)], {}, options)
  assert.deepEqual(result.missing, ['item:1:embedded-captions:1:unverified'])
  assert.equal(result.captions.length, 0)
  assert.equal(result.chapters.length, 2)
  const chapterFile = await fixture('chapters.mkv', [], ['-write_crc32', '0'])
  const chapter = await readFile(chapterFile), title = chapter.indexOf('正文')
  assert.ok(title > 0)
  chapter.write('//hide', title)
  await writeFile(chapterFile, chapter)
  const report = await collectEmbedded([await inspect(chapterFile)], {}, options)
  assert.deepEqual(report.missing, [])
  assert.equal(readText(prepareText(report)).rows[1].text, '██████')
  chapter[title] = 0xff
  await writeFile(chapterFile, chapter)
  const invalid = await collectEmbedded([await inspect(chapterFile)], {}, options)
  assert.equal(invalid.chapters.length, 0)
  assert.deepEqual(invalid.missing, ['item:1:embedded-chapters:unverified'])
})

run('cap the whole edition without truncating a track or displacing existing IDs', async () => {
  const item = await inspect(await fixture('many.mkv', Array(7).fill(srt)))
  const result = await collectEmbedded([item, { ...item, item: 2 }], { captions: [{ id: 'S6' }] }, options)
  assert.deepEqual(result.captions.map(t => t.id), Array.from({ length: 12 }, (_, i) => `S${i < 5 ? i + 1 : i + 2}`))
  assert.ok(result.captions.every(t => t.events.length === 2))
  assert.deepEqual(result.missing, ['item:2:embedded-captions:6:limited', 'item:2:embedded-captions:7:limited'])
})

run('limit a large track, decline unrelated objects, isolate failed probes, propagate cancellation', async () => {
  const large = Array.from({ length: 9 }, (_, i) => `${i + 1}\n00:00:00,${i}00 --> 00:00:00,${i}50\n${'a'.repeat(60000)}\n\n`).join('')
  const item = await inspect(await fixture('large.mkv', [large], ['-write_crc32', '0']))
  const limited = await collectEmbedded([item], {}, options)
  assert.equal(limited.captions.length, 0)
  assert.deepEqual(limited.missing, ['item:1:embedded-captions:1:limited'])
  assert.equal(limited.chapters.length, 2)
  const dub = await inspect(await fixture('dub.mka', [srt]))
  const other = { item: 2, main: { meta: { kind: 'video' } }, audio: dub.main, audioOffset: 0.3 }
  const wrong = await collectEmbedded([other], {}, options)
  assert.deepEqual(wrong.missing, ['item:2:embedded-audio-captions:time-unverified', 'item:2:embedded-audio-chapters:time-unverified'])
  const fail = await collectEmbedded([item], {}, { ...options, ffprobe: join(root, 'private-unavailable') })
  assert.equal(fail.missing.length, 2)
  assert.doesNotMatch(JSON.stringify(fail), /private-|vlens-local/)
  const controller = new AbortController()
  const canceled = collectEmbedded([item], {}, { ...options, signal: controller.signal })
  controller.abort()
  await assert.rejects(canceled, { name: 'AbortError' })
  item.main.file = 'https://example.invalid/private-forbidden'
  assert.deepEqual(await collectEmbedded([item], {}, options), { captions: [], chapters: [],
    missing: ['item:1:embedded-captions:unsupported', 'item:1:embedded-chapters:unsupported'] })
})

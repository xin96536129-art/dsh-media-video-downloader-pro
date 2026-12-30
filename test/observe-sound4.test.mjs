import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, root } from './observe-harness.mjs'

after(cleanup)
const { inspectClock, localObject } = await import('../lib/observe/clock.mjs')
const { inspectAudio } = await import('../lib/observe/audio.mjs')
const { scanWave, waveWindow } = await import('../lib/observe/wave.mjs')
const { parseCaptions, prepareText, readText } = await import('../lib/observe/text.mjs')
const ff = 'ffmpeg', ffprobe = 'ffprobe'
const missing = [ff, ffprobe].some(bin => spawnSync(bin, ['-version'], { stdio: 'ignore', windowsHide: true }).status !== 0)
const run = (name, fn) => test(name, { skip: missing && 'FFmpeg and ffprobe required' }, fn)
const render = (name, ...args) => {
  const file = join(root, name)
  execFileSync(ff, ['-nostdin', '-v', 'error', '-y', ...args, file], { windowsHide: true, timeout: 20_000 })
  return file
}
async function inspect(file, kind = 'video') {
  const { meta } = await inspectClock(file, { kind, ffprobe })
  return { kind, main: { file, meta }, audioState: meta.hasAudio ? 'embedded' : 'absent' }
}

// Hand-coded signed 16-bit PCM; no media is downloaded and no real model runs.
async function pcm16(name, rate, channels, values) {
  const n = values.length / channels, wav = Buffer.alloc(44 + n * channels * 2)
  wav.write('RIFF'); wav.writeUInt32LE(36 + n * channels * 2, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(channels, 22)
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * channels * 2, 28); wav.writeUInt16LE(channels * 2, 32)
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n * channels * 2, 40)
  for (let i = 0; i < n * channels; i++) wav.writeInt16LE(values[i], 44 + i * 2)
  const file = join(root, name)
  await writeFile(file, wav)
  return inspect(file, 'audio')
}
const sine = (rate, n, frequency = 440, amplitude = 12000) =>
  Array.from({ length: n }, (_, i) => Math.round(amplitude * Math.sin(2 * Math.PI * frequency * i / rate)))

// A Bilibili MV (official AAC/MP4) declares its second AAC frame 1016 ticks long
// while the decoder still emits its 1024 samples: every later frame PTS trails the
// continuous decoded sample count by 8 samples (0.167 ms), and the last frame is
// 1008 samples. The audio is complete and continuous; rejecting it blocks real
// opens. The first two frames must still match clock.first exactly and any
// larger jump remains AUDIO_GAP below.
run('remuxed AAC with an 8-sample declared-frame shortfall is measured on the sample clock', async () => {
  const source = (await pcm16('drift-in.wav', 48000, 1, sine(48000, 48000))).main.file
  const file = render('drift.mp4', '-f', 'lavfi', '-i', 'color=s=32x32:d=2:r=10', '-i', source,
    '-af', 'asetpts=PTS-if(gte(N\\,2)\\,8\\,0)', '-c:a', 'aac', '-c:v', 'mpeg4')
  const item = await inspect(file), meta = item.main.meta
  assert.deepEqual([meta.audioClock.first, meta.audioClock.end, meta.audioEnd, meta.duration],
    [0, 47992, 47992 / 48000, 2])
  const data = await scanWave(item, { ff }), s = data.summary
  // 47 AAC frames: 46*1024 + 896 = 48000 decoded, but the container declares
  // 47992; the 8-sample tail belongs to the frame ending at clock.end.
  assert.deepEqual([s.samples, s.decodedSamples, s.ptsDriftSamples, s.start, s.end, s.clockEnd],
    [47992, 48000, 8, 0, 47992 / 48000, 47992 / 48000])
  assert.equal(s.samples, meta.audioClock.end - meta.audioClock.first)
  assert.ok(s.peak && s.peak.at < s.end)
  assert.ok(!('ptsDriftSamples' in waveWindow(data, 0, 0.1, 1)[0]))

  // Windows that start at sample zero used to fail AUDIO_GAP (PTS drift and an
  // 8-sample atrim tail overrun). Both measurements now agree on samples/levels.
  for (const span of [[0, 0.1], [0, 0.2], [0, 0.5], [0.02, 0.1]]) {
    const [row] = waveWindow(data, ...span, 1)
    const levels = await inspectAudio(file, { ff, span, duration: meta.duration, audioClock: meta.audioClock })
    assert.equal(row.support, undefined)
    assert.equal(levels.samples, row.samples)
    assert.equal(row.samples, Math.round((span[1] - span[0]) * 48000))
    for (const name of ['peakDb', 'rmsDb']) assert.ok(Math.abs(row[name] - levels[name]) < 0.00051, `${name} ${span}`)
    assert.equal(levels.ptsDriftSamples, 8)
    assert.equal(levels.heard, false)
  }
  // [0.3,0.4] starts inside a frame, where atrim absorbs the drift: the same
  // file must not succeed only for some interval phases.
  const [mid] = waveWindow(data, 0.3, 0.4, 1)
  const levels = await inspectAudio(file, { ff, span: [0.3, 0.4], duration: meta.duration, audioClock: meta.audioClock })
  assert.deepEqual([mid.samples, levels.samples, levels.ptsDriftSamples], [4800, 4800, undefined])
})

run('a real 5 ms PTS gap or overlap is still rejected by the wave scan and level reader', async () => {
  const source = (await pcm16('jump-in.wav', 48000, 1, sine(48000, 48000))).main.file
  for (const [name, sign] of [['jump-up.mp4', '+'], ['jump-down.mp4', '-']]) {
    const file = render(name, '-f', 'lavfi', '-i', 'color=s=32x32:d=2:r=10', '-i', source,
      '-af', `asetpts=PTS${sign}if(between(T\\,0.68\\,0.85)\\,0.005/TB\\,0)`, '-c:a', 'aac', '-c:v', 'mpeg4')
    const item = await inspect(file), meta = item.main.meta
    assert.equal(meta.audioClock.end, 48000, 'clock packet audit accepts the edited timestamps')
    await assert.rejects(scanWave(item, { ff }), { code: 'AUDIO_GAP' })
    const overlaps = { ff, duration: meta.duration, audioClock: meta.audioClock }
    // This span covers the 240-sample (5 ms) timestamp jump; the shorter span
    // before it is unaffected, so rejection is about the actual discontinuity.
    await assert.rejects(inspectAudio(file, { ...overlaps, span: [0, 0.7] }), { code: 'AUDIO_GAP' })
    assert.equal((await inspectAudio(file, { ...overlaps, span: [0, 0.3] })).samples, 14400)
  }
})

// Direct-encoded AAC in Matroska: the clock is milliseconds (44100 samples for
// 1 s) while the decoder emits 44 complete AAC frames = 45056 samples; the last
// access unit starts at 998 ms (< 1000 ms) and ends past the edited timeline by
// 956 samples (< one 1024-sample frame). This is the same trimmed final access
// unit as MP4, but in matroska; it must report the presented 44100 samples and
// keep the decoded total. Real timestamp jumps or dropped frames stay rejected.
run('AAC in Matroska with a trimmed final access unit is measured; a real jump or drop is still AUDIO_GAP', async () => {
  const source = (await pcm16('mkv-in.wav', 44100, 1, sine(44100, 44100))).main.file
  const clean = render('mkv-aac.mkv', '-i', source, '-c:a', 'aac', '-b:a', '64k')
  const item = await inspect(clean, 'audio'), meta = item.main.meta
  assert.deepEqual([meta.audioClock.first, meta.audioClock.end, meta.audioStart, meta.audioEnd, meta.duration], [0, 1000, 0, 1, 1])
  const data = await scanWave(item, { ff }), s = data.summary
  assert.deepEqual([s.samples, s.decodedSamples, s.ptsDriftSamples, s.start, s.end, s.clockEnd],
    [44100, 45056, 22, 0, 1, 1])
  for (const span of [[0, 0.2], [0.8, 1]]) {
    const [row] = waveWindow(data, ...span, 1)
    const levels = await inspectAudio(clean, { ff, span, duration: 1, audioClock: meta.audioClock })
    assert.equal(row.samples, 8820)
    assert.equal(levels.samples, 8820)
    for (const name of ['peakDb', 'rmsDb']) assert.ok(Math.abs(row[name] - levels[name]) < 0.00051, `${name} ${span}`)
  }
  // A 5 ms mid-stream timestamp jump (matroska clock audit refuses the edited
  // timeline; bypassing it must still fail in the wave reader) and a dropped
  // 4096-sample frame are both rejected, not absorbed by the edited-tail rule.
  for (const [name, filter, code] of [
    ['mkv-aac-jump.mkv', 'asetpts=PTS+if(between(T\\,0.68\\,0.85)\\,0.005/TB\\,0)', 'TIME_UNVERIFIED'],
    ['mkv-aac-drop.mkv', 'aselect=not(eq(n\\,5))', 'TIME_UNVERIFIED'],
  ]) {
    const bad = render(name, '-i', source, '-af', filter, '-c:a', 'aac', '-b:a', '64k')
    await assert.rejects(inspect(bad, 'audio'), { code })
    const altered = { ...meta, ...await localObject(bad, 'audio') }
    await assert.rejects(scanWave({ ...item, main: { file: bad, meta: altered } }, { ff }), { code: 'AUDIO_GAP' })
  }
})

run('full-scale clipping, two samples and exact half-open window edges match the hand-coded PCM', async () => {
  const clipped = await pcm16('clip.wav', 48000, 2, Array.from({ length: 4801 * 2 }, (_, i) => i % 2 ? 32767 : -32768))
  const wave = await scanWave(clipped, { ff }), s = wave.summary
  assert.deepEqual([s.samples, s.channels, s.silent, s.peakDb, s.peak.at, s.peak.channel], [4801, 2, false, 0, 0, 1])
  assert.ok(s.channelPeakDb.every(x => Math.abs(x) < 0.001))
  assert.ok(Math.abs(s.rmsDb) < 0.001 && Math.abs(s.channelRmsDb[0]) < 0.001 && Math.abs(s.channelRmsDb[1]) < 0.001)

  const two = await pcm16('two.wav', 44100, 1, [8192, -32768])
  const tiny = await scanWave(two, { ff }), t = tiny.summary
  assert.deepEqual([t.samples, t.silent, t.peakDb, t.peak, t.edge],
    [2, false, 0, { at: 1 / 44100, channel: 1 }, { at: 1 / 44100, channel: 1, stepDb: 1.938 }])
  assert.ok(Math.abs(t.rmsDb - 10 * Math.log10((0.25 ** 2 + 1) / 2)) < 0.00051)
  const [end] = waveWindow(tiny, 1 / 44100, 2 / 44100, 1)
  // The single 882-sample activity block is the actual statistical support.
  assert.deepEqual([end.start, end.end, end.support, end.samples, end.peak.at, end.peak.channel],
    [1 / 44100, 2 / 44100, [0, 2 / 44100], 2, 1 / 44100, 1])
  assert.deepEqual(waveWindow(tiny, 2 / 44100, 2 / 44100), [])
})

// The cases below pass on the frozen baseline as well: they pin the text
// boundaries checked alongside the audio fix (BOM, CRLF/CR, raw HTML/ASS-like
// tags, overlapping cues, half-open cue points, astral search offsets).
test('caption encoding, tags, overlaps, half-open points and Unicode search stay literal and exact', () => {
  const vtt = '\uFEFFWEBVTT\r\nKind: captions\r\n\r\nNOTE ignored\r\n\r\nid-1\r\n00:00.500 --> 00:01.000 align:start\r\n<v 说话人>你好</v> {\\an8}世界\r\n\r\n00:00.900 --> 00:02.000\r\n😀重叠\r\n'
  const events = parseCaptions(vtt, 'vtt')
  assert.deepEqual(events, [
    { start: 0.5, end: 1, text: '<v 说话人>你好</v> {\\an8}世界' },
    { start: 0.9, end: 2, text: '😀重叠' },
  ])
  const index = prepareText({ captions: [{ id: 'S1', lang: 'zh', kind: 'manual', events }] })
  const at = readText(index, { fields: ['captions'], at: [0.95, 1, 0.9, 1.2] }).rows
  assert.deepEqual(at.map(r => [r.requested, r.ref]),
    [[0.95, 'S1.1'], [0.95, 'S1.2'], [1, 'S1.2'], [0.9, 'S1.1'], [0.9, 'S1.2'], [1.2, 'S1.2']])
  assert.deepEqual(readText(index, { fields: ['captions'], span: [1, 1.2] }).rows.map(r => r.ref), ['S1.2'])
  assert.deepEqual(readText(index, { fields: ['captions'], span: [0.5, 0.9] }).rows.map(r => r.ref), ['S1.1'])
  // Raw markup stays source text; a literal query inside a tag is found at
  // code point offsets, never at UTF-16 or decoded-HTML positions.
  const markup = readText(index, { query: '说话人' }).rows
  assert.deepEqual(markup.map(r => [r.ref, r.match, r.range]), [['S1.1', [3, 6], [0, 22]]])
  assert.equal(markup[0].text, events[0].text)
  assert.deepEqual(readText(index, { query: '{\\an8}世界' }).rows.map(r => r.match), [[14, 22]])
  const hits = readText(index, { query: '世界😀' }).rows
  assert.deepEqual(hits.map(r => [r.ref, r.hit, r.match]), [['S1.1', 1, [20, 22]], ['S1.2', 1, [0, 1]]])
  assert.deepEqual(readText(index, { query: '😀重' }).rows.map(r => [r.ref, r.match]), [['S1.2', [0, 2]]])

  const srt = '\uFEFF1\r00:00:00,500 --> 00:00:01,500\r<i>前</i>\r\r2\r00:00:01,000 --> 00:00:02,000\r后\r'
  assert.deepEqual(parseCaptions(srt, 'srt'), [
    { start: 0.5, end: 1.5, text: '<i>前</i>' }, { start: 1, end: 2, text: '后' },
  ])
  const malformed = [
    ['srt', '1\n00:00:01,000 --> 00:00:01,000\nx'],
    ['srt', '1\n00:60:00,000 --> 01:00:00,000\nx'],
    ['vtt', 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000\n\n00:00.000 --> 00:01.000\nx'],
    ['srt', '1\n00:00:01,000 --> 00:00:02,000\nx\n2\n00:00:03,000 --> 00:00:04,000\nprivate'],
  ]
  for (const [format, source] of malformed) assert.throws(() => parseCaptions(source, format), e => /^[A-Z_]+$/.test(e.code) && !e.message.includes('private'))
  // A chapter without an end is a point, never an inferred interval.
  const chapter = prepareText({ chapters: [{ start: 3, text: '点' }] })
  assert.equal(readText(chapter, { fields: ['chapters'], at: [3] }).rows.length, 1)
  assert.equal(readText(chapter, { fields: ['chapters'], at: [3.5] }).rows.length, 0)
  assert.equal(readText(chapter, { fields: ['chapters'], span: [3.01, 4] }).rows.length, 0)
  assert.equal(readText(chapter, { fields: ['chapters'], span: [3, 3.01] }).rows.length, 1)
})

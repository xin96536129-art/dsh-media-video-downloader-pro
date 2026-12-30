import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, root } from './observe-harness.mjs'

after(cleanup)
const { inspectAudio, transcribeSpan } = await import('../lib/observe/audio.mjs')
const { inspectClock } = await import('../lib/observe/clock.mjs')
const { scanWave, waveWindow } = await import('../lib/observe/wave.mjs')
const { parseCaptions, prepareText, readText } = await import('../lib/observe/text.mjs')
const ff = 'ffmpeg', ffprobe = 'ffprobe', rate = 16000
const missing = [ff, ffprobe].some(cmd => spawnSync(cmd, ['-version'], { stdio: 'ignore', windowsHide: true }).status !== 0)
const run = (name, fn) => test(name, { skip: missing && 'FFmpeg and ffprobe required' }, fn)

// Local, deterministic non-speech PCM. No source URL, installed weights or real model.
async function pcm(name, channels, sample, count = rate) {
  const file = join(root, name + '.wav'), size = count * channels * 2
  const wav = Buffer.alloc(44 + size)
  wav.write('RIFF'); wav.writeUInt32LE(36 + size, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(channels, 22)
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * channels * 2, 28); wav.writeUInt16LE(channels * 2, 32)
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(size, 40)
  for (let i = 0; i < count; i++) for (let k = 0; k < channels; k++) {
    wav.writeInt16LE(sample(i, k), 44 + 2 * (channels * i + k))
  }
  await writeFile(file, wav)
  return file
}
async function scan(file, maxBytes) {
  const { meta } = await inspectClock(file, { kind: 'audio', ffprobe })
  const wave = await scanWave({ main: { file, meta }, audioState: 'embedded' }, { ff, maxBytes })
  return { wave, options: { ff, duration: meta.duration, waveSummary: wave.summary, audioClock: meta.audioClock } }
}

run('an out-of-window maximum cannot hide a quieter in-window peak, or lend it its dB', async () => {
  const file = await pcm('edges', 2, (i, k) => k === 0 && (i === 16 || i === 15840) ? -32768
    : k === 1 && i === 8000 ? 8192 : i === 200 ? 4096 : 0)
  const { wave, options } = await scan(file)
  for (const span of [[0.01, 0.99], [0.01, 0.9], [0.1, 0.99]]) {
    const [row] = waveWindow(wave, ...span, 1)
    const exact = await inspectAudio(file, { ...options, span })
    assert.equal(row.peakDb, 0)
    assert.deepEqual(row.peak, { at: 0.5, channel: 2, db: -12.041 })
    assert.ok(Math.abs(exact.peakDb - row.peak.db) < 0.00051)
    assert.equal(row.edge.at, 0.5)
  }
  // Sample 200 is real but shares a storage block with the stronger sample
  // 16. The proper fallback is an exact cut, never a fabricated location.
  assert.equal(waveWindow(wave, 0.01, 0.5, 1)[0].peak, undefined)
  assert.equal((await inspectAudio(file, { ...options, span: [0.01, 0.5] })).silent, false)
  assert.equal(waveWindow(wave, 0.501, 0.99, 1)[0].peak, undefined)
  assert.equal(wave.summary.peak.at, 0.001)
})

run('bounded rise navigation: local gains behind a larger drop, sparse transients, negatives and uncertain boundaries', async t => {
  // Same signed-magnitude noise at different levels. A louder competing
  // channel can take all three legacy anchors without masking the local rise.
  const truth = [0.4, 0.5, 0.6, 0.7, 0.4, 0.65, null, null, null, null, 0.02]
  const file = await pcm('gain', 2, (i, channel) => {
    const n = Math.floor(i / rate), j = i % rate
    if (channel) return (n < 4 || n === 6) && j < rate / 5 ? 16384 : 0
    if (n === 7) return j < rate / 2 ? (j % 2 ? 512 : -512) : (j % 16 < 8 ? 512 : -512) // equal energy
    if (n === 8) return 0
    if (n === 9) return 4096 + i % 53
    const active = truth[n] !== null && j >= truth[n] * rate && j < truth[n] * rate + (n === 5 ? 1 : 1600)
    const magnitude = !active ? 256 : n === 5 ? 24576 : 1024 + n * 128
    return (i * 83 % 193) < 96 ? magnitude : -magnitude
  }, truth.length * rate)
  const { wave } = await scan(file), opt = { rises: true }
  assert.equal(wave.bins.byteLength, truth.length * 50 * 10 * 8)
  let recovered = 0, positiveChanges = 0, falseAlarms = 0
  for (const [i, target] of truth.entries()) {
    const [baseline] = waveWindow(wave, i, i + 1, 1)
    const [{ rise, ...retained }] = waveWindow(wave, i, i + 1, 1, opt)
    assert.deepEqual(retained, baseline)
    if (target === null) {
      if (rise) falseAlarms++
      continue
    }
    const match = anchor => anchor && Math.abs(anchor.at - (i + target)) <= 0.020001 && anchor.channel === 1
    if (baseline.change?.deltaDb > 0 && match(baseline.change)) positiveChanges++
    if (i < 4) assert.ok(![baseline.peak, baseline.edge, baseline.change].some(match))
    if (i === 10) { assert.equal(rise, undefined); continue } // insufficient in-span history
    assert.ok(match(rise))
    assert.ok(rise.gainDb >= 6 && rise.support[0] >= i && rise.support[1] <= i + 1)
    recovered++
  }
  t.diagnostic(`7 known rises, 4 negatives: positive change ${positiveChanges}/7, local rise ${recovered}/7, false alarms ${falseAlarms}/4`)
  assert.ok(recovered > positiveChanges && !falseAlarms)
  // The candidate can straddle output rows but never take context from
  // outside the authorized request, including a fraction of either edge.
  assert.ok(waveWindow(wave, 0.34, 0.44, 5, opt).some(r => r.rise?.at === 0.4))
  for (const span of [[0.341, 0.44], [0.34, 0.439]]) assert.equal(waveWindow(wave, ...span, 1, opt)[0].rise, undefined)
  const { wave: coarse } = await scan(file, 4096)
  assert.ok(coarse.summary.blockSamples > coarse.summary.activitySamples)
  assert.ok(waveWindow(coarse, 0, 11, 4, opt).every(row => !row.rise))
})

run('decoded channel selection measures only the requested samples; bad indices never become silent channels', async () => {
  const file = await pcm('six', 6, (i, k) => i === 8000 ? 256 << k : 0)
  const { wave, options } = await scan(file)
  const span = [0.5, 0.51]
  for (const audioChannel of [1, 3, 6]) {
    const levels = await inspectAudio(file, { ...options, span, audioChannel })
    assert.equal(levels.samples, 160)
    assert.equal(levels.heard, false)
    assert.ok(Math.abs(levels.peakDb - wave.summary.channelPeakDb[audioChannel - 1]) < 0.00051)
    assert.ok(Math.abs(levels.rmsDb - levels.peakDb + 10 * Math.log10(160)) < 0.000002)
  }
  for (const audioChannel of [0, -1, 1.5, null, '1', '1,anull', 7, 33]) {
    await assert.rejects(inspectAudio(file, { ...options, span, audioChannel }), { code: 'INVALID_VIEW' })
  }
  await assert.rejects(inspectAudio(file, { ff, duration: 1, span, audioChannel: 7 }), { code: 'INVALID_VIEW' })
  await assert.rejects(inspectAudio(file, { ...options, waveSummary: { ...wave.summary, channels: 7 }, span, audioChannel: 7 }),
    { code: 'SYNC_UNVERIFIED' })
  assert.equal((await inspectAudio(file, { ...options, span: [0.4, 0.5], audioChannel: 6 })).silent, true)
  const wide = await pcm('wide', 32, (i, k) => k === 31 && i === 8000 ? 16384 : 0)
  const last = await inspectAudio(wide, { ff, duration: 1, span, audioChannel: 32 })
  assert.ok(Math.abs(last.peakDb - 20 * Math.log10(0.5)) < 1e-6)
})

// Reference measurements come from continuous decoding, not atrim or the
// wave index. Equal counts and timestamps alone missed a 0.254 dB AAC error
// here after two seconds of preroll. Prime/trim details are muxer-dependent.
for (const [codec, extension, delay] of [
  ['aac', 'm4a', 0], ['aac', 'mp4', 0.25], ['aac', 'mkv', -0.02],
  ['libopus', 'mkv', 0.25], ['libopus', 'mkv', -0.25],
]) run(`late ${codec} cut at signed offset ${delay}: native channels match continuous PCM`, async t => {
  const encode = (args, input) => execFileSync(ff, ['-v', 'error', '-nostdin', ...args],
    { input, windowsHide: true, timeout: 15000, maxBuffer: 8 << 20 })
  if (codec === 'libopus' && !/\blibopus\b/.test(encode(['-encoders']).toString())) return t.skip('libopus encoder unavailable')
  const file = join(root, `${codec}-${delay}.${extension}`), input = Buffer.alloc(48000 * 4 * 5)
  for (let i = 0; i < 48000 * 5; i++) {
    const x = (317 * i % 16384) - 8192
    input.writeInt16LE(x, i * 4); input.writeInt16LE(x >> 2, i * 4 + 2)
  }
  encode([...(delay ? ['-f', 'lavfi', '-i', 'color=s=32x32:d=6:r=5'] : []),
    '-f', 's16le', '-ac', '2', '-ar', '48000', '-i', 'pipe:0', '-c:a', codec,
    ...(delay ? ['-af', `asetpts=PTS+(${delay})/TB`, '-c:v', 'mpeg4', '-avoid_negative_ts', 'disabled'] : []), file], input)
  const { meta } = await inspectClock(file, { kind: delay ? 'video' : 'audio', ffprobe })
  const wave = await scanWave({ main: { file, meta }, audioState: 'embedded' }, { ff })
  const { audioClock, duration, audioStart } = meta
  if (delay > 0) {
    assert.ok(audioStart > 0)
    await assert.rejects(inspectAudio(file, { ff, duration, audioClock, waveSummary: wave.summary,
      audioChannel: 2, span: [0, audioStart] }), { code: 'AUDIO_GAP' })
  }
  if (delay < 0) assert.ok(audioClock.first < 0 && audioStart === 0)
  const raw = encode(['-copyts', '-i', file, '-map', '0:a:0', '-c:a', 'pcm_f64le', '-f', 'f64le', 'pipe:1'])
  if (delay < 0) {
    const head = await inspectAudio(file, { ff, duration, audioClock, waveSummary: wave.summary,
      audioChannel: 1, span: [0, 0.01] })
    let peak = 0
    for (let i = 0; i < 480; i++) peak = Math.max(peak, Math.abs(raw.readDoubleLE(i * 16)))
    assert.equal(head.samples, 480)
    assert.ok(Math.abs(head.peakDb - 20 * Math.log10(peak)) < 1e-6)
  }
  const span = [3.2, 3.8], first = Math.round((span[0] - audioStart) * 48000), samples = 28800
  for (const audioChannel of [undefined, 1, 2]) {
    const result = await inspectAudio(file, { ff, span, duration, audioClock, waveSummary: wave.summary, audioChannel })
    assert.deepEqual([result.start, result.end, result.samples, result.heard], [...span, samples, false])
    let peak = 0, energy = 0, n = 0
    for (let i = first; i < first + samples; i++) for (let k = 0; k < 2; k++) {
      if (audioChannel && k + 1 !== audioChannel) continue
      const value = raw.readDoubleLE((i * 2 + k) * 8)
      peak = Math.max(peak, Math.abs(value)); energy += value * value; n++
    }
    assert.ok(Math.abs(result.peakDb - 20 * Math.log10(peak)) < 1e-6)
    assert.ok(Math.abs(result.rmsDb - 10 * Math.log10(energy / n)) < 1e-6)
  }
})

run('opposed channels cancel only in ASR input; selection restores signed PCM without unapproved context', async t => {
  const file = await pcm('opposed', 2, (i, k) => i < 4000 ? 16384 : i >= 12000 ? 0
    : k === 0 ? 8192 : i < 8000 ? -8192 : -8191)
  const { options } = await scan(file)
  const modelDir = join(root, 'placeholder')
  await mkdir(modelDir)
  for (const name of ['config.json', 'model.bin', 'tokenizer.json']) await writeFile(join(modelDir, name), 'placeholder')
  const opts = { ...options, modelDir, span: [0.25, 0.5] }
  const inputs = []
  t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    if (cmd !== 'python') return spawn(cmd, args, opts)
    // Protocol stub: exercise real FFmpeg and inspect precisely what would reach ASR.
    const proc = spawn(process.execPath, ['-e', `process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({version:'0.0.0',language:'zh',languageProbability:1,events:[]})))`], opts)
    const end = proc.stdin.end.bind(proc.stdin)
    proc.stdin.end = data => { inputs.push(data); return end(data) }
    return proc
  })
  const mix = await transcribeSpan(file, opts)
  assert.equal(mix.skipped, 'asr_input_silence')
  assert.deepEqual([mix.heard, mix.events, inputs.length], [false, [], 0])
  assert.equal((await inspectAudio(file, opts)).silent, false)
  const zero = await transcribeSpan(file, { ...opts, span: [0.75, 1] })
  assert.equal(zero.skipped, 'digital_silence')
  assert.equal(inputs.length, 0)
  for (const audioChannel of [1, 2]) {
    const report = await transcribeSpan(file, { ...opts, audioChannel })
    assert.equal(report.heard, false)
    assert.equal(report.timing, 'estimated')
    const data = inputs[audioChannel - 1]
    assert.equal(data.length, 4000 * 4)
    for (let i = 0; i < data.length; i += 4) assert.equal(data.readFloatLE(i), audioChannel === 1 ? 0.25 : -0.25)
  }
  const faint = await transcribeSpan(file, { ...opts, span: [0.5, 0.75] })
  assert.equal(faint.skipped, undefined)
  assert.equal(inputs.length, 3)
  assert.ok(inputs[2].readFloatLE(0) > 0)
})

const captions = events => prepareText({ captions: [{ id: 'S1', events }] })
test('literal evidence keeps signed gaps and reverse order on both sides of page boundaries', () => {
  const index = captions([{ start: 0, end: 1, text: '甲' }, { start: 60, end: 61, text: '乙' },
    { start: 60.5, end: 62, text: '丙' }, { start: 2, end: 3, text: '丁' }])
  const rows = [0, 1, 2, 3].map(offset => readText(index, { limit: 1, offset, query: '甲乙丙丁' }).rows[0])
  assert.deepEqual(rows.map(r => r.join), [
    { afterSeconds: 59 }, { beforeSeconds: 59, afterSeconds: -0.5 },
    { beforeSeconds: -0.5, afterSeconds: -60, afterReversed: true }, { beforeSeconds: -60, beforeReversed: true },
  ])
  assert.ok(rows.every(r => r.hit === 1))
  assert.equal(readText(index, { query: '乙' }).rows[0].join, undefined)
  assert.equal(readText(index, { query: '甲丙', refs: ['S1.1', 'S1.3'] }).rows.length, 0)
})

test('only verified WebVTT activations refine literal evidence, never raw offsets, cue times or other formats', () => {
  const index = text => JSON.parse(JSON.stringify(captions(parseCaptions(`WEBVTT\n\n00:01.000 --> 00:05.000\n${text}`, 'vtt'))))
  const source = '🙂前<00:02.123><v 甲>中</v><00:00:04.001>后'
  const vtt = index(source)
  for (const [query, at] of [['前', 1], ['中', 2.123], ['后', 4.001], ['甲', undefined], ['02.123', undefined]]) {
    const [hit] = readText(vtt, { query }).rows
    assert.deepEqual([hit.start, hit.end, hit.vttActivation], [1, 5, at])
    assert.equal([...source].slice(...hit.match).join(''), query)
  }
  assert.equal(readText(vtt, {}).rows[0].text, source)
  for (const text of ['<00:01.000>后', '<00:05.000>后', '<00:02.000>后<00:01.900>',
    '<00:02.000>后<00:02.000>', '<00:02.000>后<00:80.000>', '<00:02.000>后<03:0>', '<00:02.000>后<00:03.000']) {
    const [hit] = readText(index(text), { query: '后' }).rows
    assert.equal(hit.vttActivation, undefined)
    assert.equal(hit.text, text)
  }
  const plain = captions([{ start: 1, end: 5, text: source }])
  assert.equal(readText(plain, { query: '后' }).rows[0].vttActivation, undefined)
  const masked = readText(index('Cookie: hidden<00:03.000>\n后'), { query: '后' })
  assert.doesNotMatch(JSON.stringify(masked), /hidden|00:03|vttActivation/)
})

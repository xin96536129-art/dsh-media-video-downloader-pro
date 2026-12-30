import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawnSync } from 'node:child_process'
import { appendFile, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { serialize } from 'node:v8'
import { cleanup, root } from './observe-harness.mjs'

after(cleanup)
const { inspectClock, localObject } = await import('../lib/observe/clock.mjs')
const { inspectAudio } = await import('../lib/observe/audio.mjs')
const { scanWave, waveWindow } = await import('../lib/observe/wave.mjs')
const ff = 'ffmpeg', ffprobe = 'ffprobe'
const missing = [ff, ffprobe].some(bin => spawnSync(bin, ['-version'], { stdio: 'ignore', windowsHide: true }).status !== 0)
const run = (name, fn) => test(name, { skip: missing && 'FFmpeg and ffprobe required' }, fn)
function render(name, ...args) {
  const file = join(root, name)
  execFileSync(ff, ['-nostdin', '-v', 'error', ...args, file], { windowsHide: true, timeout: 15_000 })
  return file
}
async function inspect(file, kind = 'audio') {
  const { meta } = await inspectClock(file, { kind, ffprobe })
  return { kind, main: { file, meta }, audioState: meta.hasAudio ? 'embedded' : 'absent' }
}

// Hand-coded, signed 16-bit PCM. A pair of opposite-polarity channels should
// not cancel in a measurement. The impulse occupies just one right sample.
async function stereo(name, rate = 8000, n = rate, fill = () => {}) {
  const file = join(root, name), wav = Buffer.alloc(44 + n * 4)
  wav.write('RIFF'); wav.writeUInt32LE(36 + n * 4, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22)
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 4, 28); wav.writeUInt16LE(4, 32)
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n * 4, 40)
  fill((i, left, right) => { wav.writeInt16LE(left, 44 + i * 4); wav.writeInt16LE(right, 46 + i * 4) })
  await writeFile(file, wav)
  return inspect(file)
}
const pulses = set => {
  for (let i = 800; i < 1600; ++i) set(i, 16384, -16384)
  set(4000, 0, -32768)
  set(7999, 1024, 0)
}

async function compareLevels({ main: { file, meta } }, data, span) {
  const [row] = waveWindow(data, ...span, 1)
  const levels = await inspectAudio(file, { ff, duration: meta.duration, span, audioClock: meta.audioClock })
  assert.ok(!row.support && !row.silent && !levels.silent)
  assert.equal(row.samples, levels.samples)
  // The navigation index reports three decimals, astats reports six.
  for (const name of ['peakDb', 'rmsDb']) assert.ok(Math.abs(row[name] - levels[name]) < 0.00051)
}

run('native stereo RMS, opposing polarity, one-sample onset and tail survive continuous queries', async () => {
  const item = await stereo('private-fixture.wav', 8000, 8000, pulses)
  const data = structuredClone(await scanWave(item, { ff })), s = data.summary
  assert.deepEqual([s.samples, s.sampleRate, s.channels, s.start, s.end, s.aligned, s.axis, s.heard],
    [8000, 8000, 2, 0, 1, true, 'item', false])
  assert.deepEqual(s.channelPeakDb, [-6.021, 0])
  assert.deepEqual(s.peak, { at: 0.5, channel: 2 })
  assert.deepEqual(s.edge, { at: 0.5, channel: 2, stepDb: 0 })
  assert.equal(s.activeSeconds, 0.14)
  assert.ok(Math.abs(s.rmsDb - 10 * Math.log10((400 + 1 + 1 / 1024) / 16000)) < 0.00051)
  await compareLevels(item, data, [0, 1])
  await compareLevels(item, data, [0.48, 0.52])
  const [opposite] = waveWindow(data, 0.1, 0.2, 1)
  assert.deepEqual([opposite.rmsDb, opposite.channelRmsDb, opposite.change.at, opposite.change.deltaDb], [-6.021, [-6.021, -6.021], 0.1, 89.979])
  const [left, right] = waveWindow(data, 0.48, 0.52)
  assert.ok(left.silent && !right.silent)
  assert.deepEqual(right.channelPeakDb, [null, 0])
  assert.deepEqual(waveWindow(data, 0.98, 1)[0].peak, { at: 7999 / 8000, channel: 1 })
  const [part] = waveWindow(data, 0.501, 0.505)
  assert.deepEqual([part.start, part.end, part.support, part.peak], [0.501, 0.505, [0.5, 0.52], undefined])
  assert.ok(JSON.stringify(s).length < 1500)
  assert.doesNotMatch(JSON.stringify([s, waveWindow(data, 0, 1)]), /private-fixture|file:|https?:|\\/)
})

run('storage decimation does not skip samples or lose peak positions and cross-block changes', async () => {
  const item = await stereo('bounded.wav', 8000, 8000, pulses)
  const fine = await scanWave(item, { ff }), coarse = await scanWave(item, { ff, maxBytes: 2048 })
  assert.ok(serialize(coarse).byteLength <= 2048)
  assert.ok(coarse.summary.blockSamples > fine.summary.blockSamples)
  assert.deepEqual(waveWindow(coarse, -1, 2, 1), waveWindow(fine, 0, 1, 1))
  for (const limit of [1, 3, 8, 16, 1000]) {
    const windows = waveWindow(fine, -1, 2, limit)
    assert.ok(windows.length > 0 && windows.length <= limit)
    assert.equal(windows.reduce((sum, w) => sum + w.samples, 0), 8000)
    assert.ok(windows.every((w, i) => w.end > w.start && w.start === (windows[i - 1]?.end ?? 0)))
    assert.equal(windows.at(-1).end, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(windows)), windows)
  }
  for (const args of [[-1, 0], [1, 2], [0.7, 0.7], [0, 1, 0], [NaN, 2]]) assert.deepEqual(waveWindow(fine, ...args), [])
  await assert.rejects(scanWave(item, { ff, maxBytes: 32 }), { code: 'INDEX_LIMIT' })
})

run('digital silence is measured, a sub-threshold LSB and a dead right channel are distinct', async () => {
  const silent = await scanWave(await stereo('silent.wav', 44100, 44443), { ff })
  assert.deepEqual([silent.summary.silent, silent.summary.activeSeconds, silent.summary.peakDb, silent.summary.samples], [true, 0, null, 44443])
  assert.ok(waveWindow(silent, 0, 2).every(w => w.silent && w.rmsDb === null && !w.change && !w.edge && !w.peak))
  const quiet = await scanWave(await stereo('quiet.wav', 44100, 44443, set => set(44442, 1, 0)), { ff })
  assert.deepEqual([quiet.summary.silent, quiet.summary.activeSeconds, quiet.summary.channelPeakDb], [false, 0, [-90.309, null]])
  assert.deepEqual(quiet.summary.peak, { at: 44442 / 44100, channel: 1 })
  assert.equal(waveWindow(quiet, 1, 2)[0].samples, 343)
})

run('24-bit 5.1 FLAC retains decoder order and a final one-LSB sample in channel six', async () => {
  const file = join(root, 'channels.flac'), pcm = Buffer.alloc(48003 * 6 * 3)
  for (let ch = 0; ch < 6; ++ch) pcm.writeIntLE((1 << 22) >> ch, (ch + 6 * (10000 + ch)) * 3, 3)
  pcm.writeIntLE(-1, pcm.length - 3, 3)
  execFileSync(ff, ['-nostdin', '-v', 'error', '-f', 's24le', '-ar', '48000', '-ac', '6', '-channel_layout', '5.1',
    '-i', 'pipe:0', '-c:a', 'flac', file], { input: pcm, windowsHide: true, timeout: 15_000 })
  const wave = await scanWave(await inspect(file), { ff })
  assert.deepEqual([wave.summary.channels, wave.summary.channelLayout, wave.summary.samples], [6, '5.1', 48003])
  assert.deepEqual(wave.summary.channelPeakDb, [-6.021, -12.041, -18.062, -24.082, -30.103, -36.124])
  const [tail] = waveWindow(wave, 1, 2, 1)
  assert.deepEqual(tail.channelPeakDb, [null, null, null, null, null, -138.474])
  assert.deepEqual(tail.peak, { at: 48002 / 48000, channel: 6 })
  assert.equal(tail.samples, 3)
})

run('separate track: preserve negative and positive starts, never infer an offset from equal durations', async () => {
  const video = await inspect(render('visual.mp4', '-f', 'lavfi', '-i', 'color=s=32x32:d=1:r=10', '-c:v', 'mpeg4'), 'video')
  await assert.rejects(scanWave(video, { ff }), { code: 'NO_AUDIO' })
  const audio = (await stereo('external.wav', 8000, 8000, pulses)).main
  const item = { ...video, audio, audioState: 'separate' }
  const unverified = await scanWave(item, { ff })
  assert.deepEqual([unverified.summary.aligned, unverified.summary.axis, unverified.summary.offset, unverified.summary.peak.at],
    [false, 'track', null, 0.5])
  for (const audioOffset of [-0.25, 0, 0.3]) {
    const wave = await scanWave({ ...item, audioOffset }, { ff })
    const [w] = waveWindow(wave, -1, 2, 1)
    assert.deepEqual([wave.summary.aligned, wave.summary.axis, w.start, w.end, w.peak.at],
      [true, 'item', audioOffset, 1 + audioOffset, 0.5 + audioOffset])
    assert.deepEqual(waveWindow(wave, -1, audioOffset), [])
  }
  await assert.rejects(scanWave({ ...item, audioOffset: NaN }, { ff }), { code: 'SYNC_UNVERIFIED' })
})

run('plain, delayed and fragmented AAC agree with levels on nonzero PCM; exclude codec tail padding', async () => {
  const source = (await stereo('aac-input.wav', 48000, 48000, pulses)).main.file
  for (const mode of ['plain', 'delayed', 'frag']) {
    const file = render(mode + '.mp4', '-f', 'lavfi', '-i', 'color=s=32x32:d=2:r=10',
      ...(mode === 'delayed' ? ['-itsoffset', '0.3'] : []), '-i', source, '-c:a', 'aac', '-c:v', 'mpeg4',
      ...(mode === 'frag' ? ['-movflags', 'frag_keyframe+empty_moov'] : []))
    const item = await inspect(file, 'video'), { audioStart, audioEnd, audioClock: clock } = item.main.meta
    const data = await scanWave(item, { ff }), s = data.summary
    assert.deepEqual([s.start, s.end, s.stream, s.aligned, s.channelLayout], [audioStart, audioEnd, clock.stream, true, 'stereo'])
    assert.equal(s.samples, clock.end - clock.first)
    assert.ok(s.decodedSamples >= s.samples && s.decodedSamples - s.samples < 1024)
    await compareLevels(item, data, [audioStart, audioEnd])
    await compareLevels(item, data, [audioStart + 0.04, audioStart + 0.12])
    if (mode === 'delayed') {
      assert.ok(audioStart > 0)
      assert.deepEqual(waveWindow(data, 0, audioStart), [])
    }
    assert.deepEqual(waveWindow(data, audioEnd, 2), [])
  }
})

run('negative source PTS and millisecond ticks: preserve actual PCM tail and the shared origin', async () => {
  const source = (await stereo('negative-input.wav', 44100, 53493)).main.file
  const item = await inspect(render('negative.mka', '-i', source, '-af', 'asetpts=PTS-0.25/TB', '-avoid_negative_ts', 'disabled', '-c:a', 'pcm_s16le'))
  const { summary: s } = await scanWave(item, { ff })
  assert.ok(s.firstPts < 0 && s.start === 0)
  assert.deepEqual([s.timeBase, s.samples, s.end], [[1, 1000], 53493, 53493 / 44100])
  assert.ok(Math.abs(s.end - s.clockEnd) < 0.002)
})

run('missing frame or internal timestamp jump with matching length is not measured as silence', async () => {
  const source = (await stereo('gap-input.wav', 44100, 88200)).main.file
  const valid = await inspect(render('reference.mka', '-i', source, '-c:a', 'pcm_s16le'))
  for (const [name, filter] of [['gap', 'aselect=not(eq(n\\,3))'], ['jump', 'asetpts=PTS+if(between(T\\,0.3\\,0.4)\\,0.005/TB\\,0)']]) {
    const file = render(name + '.mka', '-i', source, '-af', filter, '-c:a', 'pcm_s16le')
    await assert.rejects(inspect(file), { code: 'TIME_UNVERIFIED' })
    // Independently test the streaming reader even if a caller supplies a
    // plausible uninterrupted clock; the corruption must still be detected.
    const meta = { ...valid.main.meta, ...await localObject(file, 'audio') }
    await assert.rejects(scanWave({ ...valid, main: { file, meta } }, { ff }), { code: 'AUDIO_GAP' })
  }
})

run('identity, missing tail, forged channel count and malformed timebase fail closed', async () => {
  const item = await stereo('identity.wav'), { meta, file } = item.main
  const altered = fields => scanWave({ ...item, main: { file, meta: { ...meta, ...fields } } }, { ff })
  await assert.rejects(altered({ audioClock: { ...meta.audioClock, den: 0 } }), { code: 'TIME_UNVERIFIED' })
  await assert.rejects(altered({ audioClock: { ...meta.audioClock, end: 8001 }, audioEnd: 8001 / 8000 }), { code: 'AUDIO_GAP' })
  await assert.rejects(altered({ channels: 1 }), { code: 'AUDIO_DECODE_FAILED' })
  await assert.rejects(scanWave(item, { ff: join(root, 'unavailable') }), { code: 'MEDIA_TOOL_UNAVAILABLE' })
  await appendFile(file, 'x')
  await assert.rejects(scanWave(item, { ff }), { code: 'INTEGRITY_FAILED' })
})

run('abort waits for decoder close and a foreign byte on the stats pipe never reaches output', async t => {
  const item = await stereo('cancel.wav')
  const controller = new AbortController(), real = childProcess.spawn
  let closed = 0, launched = 0
  const mock = t.mock.method(childProcess, 'spawn', (exe, args, opts) => {
    const proc = ++launched === 1 ? real(exe, args, opts) : real(process.execPath, ['-e', 'process.stderr.write("private bytes\\n")'], opts)
    if (launched === 1) proc.once('spawn', () => controller.abort())
    proc.once('close', () => { closed++ })
    return proc
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(scanWave(item, { ff, signal: AbortSignal.abort() }), { code: 'CANCELED' })
    assert.equal(launched, 0)
    await assert.rejects(scanWave(item, { ff, signal: controller.signal }), { code: 'CANCELED' })
    assert.equal(closed, 1)
    await assert.rejects(scanWave(item, { ff }), e => e.code === 'AUDIO_DECODE_FAILED' && !e.message.includes('private'))
    assert.equal(closed, 2)
  } finally { mock.mock.restore(); syncBuiltinESMExports() }
})

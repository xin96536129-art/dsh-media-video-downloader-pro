import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, root } from './observe-harness.mjs'

after(cleanup)
const { inspectClock } = await import('../lib/observe/clock.mjs')
const { inspectAudio } = await import('../lib/observe/audio.mjs')
const { scanWave, waveWindow } = await import('../lib/observe/wave.mjs')
const ff = 'ffmpeg', ffprobe = 'ffprobe'
const missing = [ff, ffprobe].some(bin => spawnSync(bin, ['-version'], { stdio: 'ignore', windowsHide: true }).status !== 0)
const run = (name, fn) => test(name, { skip: missing && 'FFmpeg and ffprobe required' }, fn)
const options = { windowsHide: true, maxBuffer: 4 << 20, timeout: 15_000 }
const encode = (...args) => execFileSync(ff, ['-v', 'error', '-nostdin', ...args], options)

// A deterministic, nonstationary numerical signal: an eight-sample shift is
// visible in a short cut, unlike silence or RMS over many identical cycles.
function fixture(name, rate, n, codec = 'aac') {
  const file = join(root, name)
  const input = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) input.writeInt16LE((i * 137 % 32768 - 16384) * (i % 5173) / 5173, 2 * i)
  execFileSync(ff, ['-v', 'error', '-nostdin', '-f', 's16le', '-ar', String(rate), '-ac', '1', '-i', 'pipe:0',
    '-af', 'asetnsamples=n=1024:p=0', '-c:a', codec, file],
    { ...options, input })
  return file
}
async function inspect(file) {
  const { meta } = await inspectClock(file, { kind: 'audio', ffprobe })
  return { main: { file, meta }, audioState: 'embedded' }
}

// Reference = uninterrupted native PCM in decoded order. No seeking, PTS
// filters, astats or plugin bins participate in deciding the expected cut.
function reference(file) {
  const pcm = encode('-copyts', '-i', file, '-map', '0:a:0', '-c:a', 'pcm_f64le', '-f', 'f64le', 'pipe:1')
  function levels(a, b) {
    let peak = 0, energy = 0
    for (let i = a; i < b; i++) {
      const v = pcm.readDoubleLE(i * 8)
      peak = Math.max(peak, Math.abs(v))
      energy += v * v
    }
    return { peakDb: 20 * Math.log10(peak), rmsDb: 10 * Math.log10(energy / (b - a)) }
  }
  return { samples: pcm.length / 8, levels }
}
async function compare(item, wave, truth, a, b) {
  const { file, meta } = item.main, { sampleRate, audioClock } = meta
  const span = [a / sampleRate, b / sampleRate], expected = truth.levels(a, b)
  const levels = await inspectAudio(file, { ff, span, duration: wave.summary.end, audioClock, waveSummary: wave.summary })
  assert.deepEqual([levels.start, levels.end, levels.samples, levels.heard], [...span, b - a, false])
  const [row] = waveWindow(wave, ...span, 1)
  for (const key of ['peakDb', 'rmsDb']) {
    assert.ok(Math.abs(levels[key] - expected[key]) < 0.000001, `cut ${key} ${a}..${b}`)
    if (!row.support) assert.ok(Math.abs(row[key] - expected[key]) < 0.00051, `scan ${key} ${a}..${b}`)
  }
}

run('AAC copied from a millisecond clock: complementary edit trims, exact count and a sustained short PTS step', async () => {
  const source = fixture('source.mka', 48000, 193536), file = join(root, 'copy.m4a')
  encode('-i', source, '-c:a', 'copy', file)
  const item = await inspect(file), { meta } = item.main, truth = reference(file)
  const { frames } = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'frame=pts,nb_samples', '-of', 'json', file], options))
  // Detect a changed muxer fixture instead of accidentally testing a clean clock.
  assert.deepEqual([meta.audioClock.first, meta.audioClock.end, truth.samples], [0, 193536, 193536])
  assert.deepEqual([frames[0].nb_samples, frames[1].pts, frames[2].pts, frames.at(-1).nb_samples], [16, 16, 1032, 1008])
  assert.ok(frames.slice(1, -1).every(f => f.nb_samples === 1024))
  const wave = await scanWave(item, { ff }), s = wave.summary
  assert.deepEqual([s.samples, s.decodedSamples, s.ptsDriftSamples, s.end, s.clockEnd], [193536, 193536, 8, 4.032, 4.032])
  for (const [a, b] of [[0, s.samples], [14400, 19200], [168000, 172800], [192000, s.samples], [s.samples - 1, s.samples]]) {
    await compare(item, wave, truth, a, b)
  }
  // The same edit cannot license even one nonexistent sample after EOF.
  const end = s.samples + 1
  const altered = { ...meta, audioClock: { ...meta.audioClock, end }, audioEnd: end / 48000 }
  await assert.rejects(scanWave({ ...item, main: { file, meta: altered } }, { ff }), {
    code: 'AUDIO_GAP', diagnostic: { reason: 'AUDIO_COUNT', expected: end, actual: s.samples, limit: 0 },
  })
})

run('an edited Matroska AAC tail contributes no padding to the last partial activity block', async () => {
  const file = fixture('partial.mka', 44100, 44188), item = await inspect(file)
  const truth = reference(file), wave = await scanWave(item, { ff }), s = wave.summary
  assert.equal(s.decodedSamples, truth.samples)
  assert.ok(s.decodedSamples > s.samples && s.samples > 44100 && s.samples < 44982)
  await compare(item, wave, truth, 44100, s.samples)
  await compare(item, wave, truth, s.samples - 1, s.samples)
})

run('a verified coarse PCM clock exposes its actual last sample, but not one sample beyond', async () => {
  const file = fixture('clocked.mka', 44100, 176411, 'pcm_s16le'), item = await inspect(file)
  const truth = reference(file), wave = await scanWave(item, { ff }), s = wave.summary
  assert.deepEqual([s.clockEnd, s.samples, s.end], [4, 176411, 176411 / 44100])
  await compare(item, wave, truth, 176400, s.samples)
  const options = { ff, duration: 5, audioClock: item.main.meta.audioClock, waveSummary: s }
  await assert.rejects(inspectAudio(file, { ...options, span: [4, (s.samples + 1) / 44100] }), { code: 'AUDIO_GAP' })
  await assert.rejects(inspectAudio(file, { ...options, waveSummary: undefined, span: [4, s.end] }), { code: 'AUDIO_GAP' })
})

run('matching total alone cannot explain a new eight-sample error at the last packet', async () => {
  const file = join(root, 'last-step.m4a')
  encode('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=1.024', '-af', 'asetpts=PTS-if(eq(N\\,48128)\\,8\\,0)', '-c:a', 'aac', file)
  const item = await inspect(file), { meta } = item.main
  // Give the scan a plausible full-length clock, but the only timestamp
  // change is a new overlap right at the tail, not a pair of boundary trims.
  const altered = { ...meta, audioClock: { ...meta.audioClock, end: 49152 }, audioEnd: 1.024 }
  await assert.rejects(scanWave({ ...item, main: { file, meta: altered } }, { ff }), {
    code: 'AUDIO_GAP', diagnostic: { reason: 'AUDIO_TAIL', frame: 47, pts: 48120, expected: 1032, actual: 1024, limit: 0 },
  })
})

run('a dropped AAC access unit and a transient overlap still fail both readers, with numeric diagnostics only', async () => {
  for (const [name, filter, actual] of [['drop', 'aselect=not(eq(n\\,32))', 33792],
    ['overlap', 'asetpts=PTS-if(eq(N\\,32768)\\,900\\,0)', 31868]]) {
    const file = join(root, name + '.m4a')
    encode('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=1.024', '-af', filter, '-c:a', 'aac', file)
    const item = await inspect(file), { duration, audioClock } = item.main.meta
    assert.equal(audioClock.end, 49152)
    await assert.rejects(scanWave(item, { ff }), e => {
      assert.equal(e.code, 'AUDIO_GAP')
      assert.deepEqual(e.diagnostic, { reason: 'AUDIO_PTS', frame: 32, pts: actual, expected: 32768, actual, limit: 48 })
      return true
    })
    await assert.rejects(inspectAudio(file, { ff, duration, audioClock, span: [0, 0.9] }), {
      code: 'AUDIO_GAP', diagnostic: { reason: 'AUDIO_PTS', expected: 32768, actual, limit: 48 },
    })
  }
})

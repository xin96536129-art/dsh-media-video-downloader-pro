import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { cleanup, root } from './observe-harness.mjs'

after(cleanup)
const { inspectClock } = await import('../lib/observe/clock.mjs')
const { inspectAudio } = await import('../lib/observe/audio.mjs')
const { scanWave } = await import('../lib/observe/wave.mjs')
const ff = 'ffmpeg', ffprobe = 'ffprobe', rate = 44100, samples = 172 * 1024
const skip = [ff, ffprobe].some(cmd => spawnSync(cmd, ['-version'], { stdio: 'ignore', windowsHide: true }).status !== 0)
const run = (name, fn) => test(name, { skip: skip && 'requires FFmpeg' }, fn)
const options = { windowsHide: true, timeout: 20000, maxBuffer: 2 << 20 }
function fixture(name, expr, scale = 1000) {
  const file = join(root, name + '.m4a'), input = Buffer.alloc(2 * samples)
  for (let i = 0; i < samples; ++i) input.writeInt16LE((i * 293 % 32768 - 16384) * (i % 997) / 997, 2 * i)
  execFileSync(ff, ['-nostdin', '-v', 'error', '-f', 's16le', '-ar', String(rate), '-ac', '1', '-i', 'pipe:0',
    '-af', 'asetnsamples=n=1024:p=0,asetpts=PTS+' + expr, '-movie_timescale', String(scale), '-c:a', 'aac', file], { ...options, input })
  return file
}
async function load(file) {
  const { meta } = await inspectClock(file, { kind: 'audio', ffprobe })
  return { main: { file, meta }, audioState: 'embedded' }
}
const stretch = 'floor((N+1024*25)/(1024*50))'
run('single edit: separate the movie duration, quantized packet clock and actual samples; expose only real PCM', async () => {
  const file = fixture('rounded', stretch), item = await load(file), c = item.main.meta.audioClock
  const pcm = execFileSync(ff, ['-nostdin', '-v', 'error', '-i', file, '-f', 'f64le', '-'], options)
  assert.equal(pcm.length, samples * 8)
  const { summary: s } = await scanWave(item, { ff })
  assert.deepEqual(c.aacEdit, { samples, packetEnd: samples + 3, declaredEnd: samples + 7, scale: 1000, ticks: 3994 })
  assert.deepEqual([s.samples, s.decodedSamples, s.ptsDriftSamples, s.end], [samples, samples, 3, samples / rate])
  const opts = { ff, duration: 5, audioClock: c, waveSummary: s }
  const span = [(samples - 13) / rate, samples / rate]
  const r = await inspectAudio(file, { ...opts, span })
  assert.equal(r.samples, 13)
  let energy = 0
  for (let i = samples - 13; i < samples; ++i) energy += pcm.readDoubleLE(i * 8) ** 2
  assert.ok(Math.abs(r.rmsDb - 10 * Math.log10(energy / 13)) < 1e-6)
  await assert.rejects(inspectAudio(file, { ...opts, span: [s.end, s.end + 1 / rate] }), { code: 'AUDIO_GAP' })
  for (const proof of [undefined, { ...c.aacEdit, samples: samples - 1 }, { ...c.aacEdit, packetEnd: samples + 2 }]) {
    const meta = { ...item.main.meta, audioClock: { ...c, aacEdit: proof } }
    await assert.rejects(scanWave({ ...item, main: { file, meta } }, { ff }), { code: 'AUDIO_GAP' })
  }
})
run('no rounding allowance for direct sample clocks, a two-sample step or a forged edit duration', async () => {
  const src = fixture('forged', stretch), data = await readFile(src), p = data.indexOf('elst')
  assert.ok(p > 0)
  data.writeUInt32BE(3995, p + 12)
  const file = join(root, 'longer.m4a'); await writeFile(file, data)
  for (const f of [file, fixture('direct', stretch, rate), fixture('jump', '2*gte(N\\,10240)')]) {
    const item = await load(f)
    assert.equal(item.main.meta.audioClock.aacEdit, undefined)
    await assert.rejects(scanWave(item, { ff }), { code: 'AUDIO_GAP' })
  }
})

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, root, harness, manifest, original } from './observe-harness.mjs'

after(cleanup)
const { fail, MediaError, runMedia } = await import('../lib/observe/clock.mjs')
const { failureDetail } = await import('../lib/observe/store.mjs')
const { rasterLayout } = await import('../lib/observe/planes.mjs')
const { scanRaster } = await import('../lib/observe/raster.mjs')
const { inspectMedia } = await import('../lib/observe/visual.mjs')
const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0)
const real = (name, fn) => test(name, { skip: missing && 'FFmpeg required' }, async t => {
  const h = await harness()
  t.after(h.stop)
  const stages = [], jobs = h.services.jobs, start = jobs.start
  jobs.start = spec => start({ ...spec, run: handle => spec.run({ ...handle, updateProgress: stage => stages.push(stage) }) })
  await fn(h, stages)
})
const ff = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { windowsHide: true, timeout: 30000 })
async function fixture(file, name) {
  const video = await original(name, 'v.mp4', await readFile(file))
  return manifest(name, { items: [{ ...video, kind: 'video' }] })
}

test('durable failures accept only measured integers on local typed errors, never text or getters', () => {
  const info = { reason: 'AUDIO_PTS', stage: 'AUDIO', frame: 8, actual: -3, expected: 'private', path: 'private', pts: Infinity }
  assert.equal(failureDetail({ code: 'AUDIO_GAP', diagnostic: info }), 'AUDIO_GAP')
  const err = new MediaError('AUDIO_GAP', info)
  assert.equal(failureDetail(err), 'AUDIO_GAP stage=AUDIO reason=AUDIO_PTS frame=8 actual=-3')
  err.diagnostic = { reason: 'private', stage: 'private', frame: 4 }
  assert.equal(failureDetail(err), 'AUDIO_GAP')
  err.diagnostic = { get stage() { throw Error('private') } }
  assert.equal(failureDetail(err), 'AUDIO_GAP')
  assert.throws(() => rasterLayout({ sourceWidth: 1, sourceHeight: 32769 }),
    e => failureDetail(e) === 'READ_LIMIT stage=LAYOUT reason=DIMENSION actual=32769 limit=32768')
})

real('watchdog, bounded output and callback failures are distinguishable after the decoder closes', async () => {
  const args = ['-f', 'lavfi', '-i', 'color=s=16x16', '-threads', '1', '-f', 'rawvideo', 'pipe:1']
  const run = opts => runMedia('ffmpeg', args, { stage: 'TRACK_TAIL', maxBytes: 2 ** 32, onData() {}, ...opts })
  await assert.rejects(run({ timeout: 25 }), e => e.code === 'READ_LIMIT' && e.diagnostic.reason === 'TIMEOUT_MS' && e.diagnostic.limit === 25)
  await assert.rejects(run({ maxBytes: 1 }), e => e.code === 'READ_LIMIT' && e.diagnostic.reason === 'OUTPUT_BYTES' && e.diagnostic.actual > 1)
  await assert.rejects(run({ onData() { fail('AUDIO_GAP', { reason: 'AUDIO_PTS', frame: 7 }) } }),
    e => failureDetail(e) === 'AUDIO_GAP stage=TRACK_TAIL reason=AUDIO_PTS frame=7')
  await assert.rejects(run({ onData() { throw Object.assign(Error('private'), { code: 'READ_LIMIT' }) } }),
    e => failureDetail(e) === 'INTEGRITY_FAILED stage=TRACK_TAIL')
})

real('a single GOP longer than the old probe window is decoded to the end; bad PTS still fail in the raster pass', async (h, stages) => {
  const file = join(root, 'long.mp4')
  ff('-f', 'lavfi', '-i', 'color=s=32x32:r=50:d=82', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '5000', '-bf', '0', '-threads', '1', file)
  const meta = await inspectMedia(file, { ffprobe: 'ffprobe', kind: 'video', verifyInRaster: true })
  const clock = meta.videoClock
  assert.equal(clock.count, 4100)
  assert.deepEqual(clock.keys, [0])
  const bad = { ...meta, videoClock: { ...clock, runs: [[0, 1, clock.runs[0][2]]] } }
  await assert.rejects(scanRaster(file, bad, { ff: 'ffmpeg' }), e => e.code === 'TIME_UNVERIFIED' && e.diagnostic.frame === 0)
  const id = await h.ready(await fixture(file, 'long'))
  assert.deepEqual(stages, ['FETCHING', 'INSPECTING', 'VERIFYING', 'ANALYZING'])
  const { catalog } = await h.page(id, { fields: ['catalog'] })
  const { decoded, pairs, ptsChecked } = catalog.items[0].analysis.video
  assert.deepEqual([decoded, pairs, ptsChecked], [4100, 4099, 4100])
  assert.ok(Object.values(catalog.elapsedMs).every(n => Number.isInteger(n) && n >= 0))
  assert.equal((await h.page(id, { at: [81.999], clean: true })).frames[0].index, 4099)
})

real('a genuine audio discontinuity remains fatal with a sanitized first mismatch across the worker boundary', async (h, stages) => {
  const file = join(root, 'gap.mp4')
  ff('-f', 'lavfi', '-i', 'color=s=32x32:r=25:d=1.8', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=1.8',
    '-af', 'asetpts=PTS+if(between(T\\,0.68\\,0.85)\\,0.005/TB\\,0)', '-c:v', 'mpeg4', '-c:a', 'aac', file)
  const id = await h.start(await fixture(file, 'reject'))
  const result = await h.jobs.get(id).done
  assert.equal(result.status, 'failed')
  assert.match(result.detail, /^AUDIO_GAP item=1 stage=AUDIO reason=AUDIO_PTS frame=\d+ pts=\d+ expected=\d+ actual=\d+ limit=\d+ · ANALYZING \d+ ms \/ 任务 \d+ ms$/)
  assert.equal(stages.at(-1), 'ANALYZING')
  assert.equal((await h.call({ action: 'read', id })).code, 'NOT_FOUND')
  assert.equal(h.saved.size, 0)
})

real('MOV sample tables are not packet counts: verify packed stereo PCM, clock and last sample', async h => {
  const file = join(root, 'packed.mov')
  ff('-f', 'lavfi', '-i', 'color=s=96x64:r=25:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1',
    '-c:v', 'mpeg4', '-c:a', 'pcm_s24le', file)
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-count_packets',
    '-show_entries', 'stream=nb_frames,nb_read_packets', '-of', 'json', file], { windowsHide: true })).streams[0]
  assert.equal(+probe.nb_frames, 48000)
  assert.ok(+probe.nb_read_packets < 48000)
  const data = await readFile(file)
  const source = await manifest('packed', { items: [{ kind: 'video', ...await original('packed', 'v.mov', data) }] })
  const id = await h.ready(source)
  const { catalog } = await h.page(id, { fields: ['catalog'] })
  const { samples, decodedSamples, channels } = catalog.items[0].analysis.sound
  assert.deepEqual([samples, decodedSamples, channels], [48000, 48000, 2])
  const { levels } = await h.page(id, { fields: ['levels'], span: [47999 / 48000, 1] })
  assert.equal(levels.samples, 1)
  assert.equal(levels.silent, true)
  // Keep the same track headers but remove a slice of the audio payload.
  const mdat = data.indexOf('mdat'), moov = data.indexOf('moov')
  assert.ok(mdat > 0 && moov > mdat + 8192)
  const broken = Buffer.concat([data.subarray(0, moov - 4100), data.subarray(moov - 4)])
  broken.writeUInt32BE(data.readUInt32BE(mdat - 4) - 4096, mdat - 4)
  const bad = await manifest('broken', { items: [{ kind: 'video', ...await original('broken', 'b.mov', broken) }] })
  const result = await h.jobs.get(await h.start(bad)).done
  assert.equal(result.status, 'failed')
  assert.match(result.detail, /INTEGRITY_FAILED|TIME_UNVERIFIED|AUDIO_GAP/)
})

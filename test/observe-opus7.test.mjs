import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { cleanup, root, harness, manifest, original } from './observe-harness.mjs'

after(cleanup)
const { scanWave } = await import('../lib/observe/wave.mjs')
const { inspectMedia } = await import('../lib/observe/visual.mjs')
const encoders = spawnSync('ffmpeg', ['-v', 'error', '-encoders'], { windowsHide: true })
const missing = !encoders.stdout?.includes('libopus') || !!spawnSync('ffprobe', ['-version'], { windowsHide: true }).error

for (const offset of [0, 250, -250]) test(`MP4 Opus pre-skip and incomplete final packet, shift ${offset}ms`,
  { skip: missing && 'requires an FFmpeg build with libopus' }, async t => {
    const key = 'p' + offset, file = join(root, key + '.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=s=32x32:d=6:r=5', '-f', 'lavfi', '-i',
      offset ? 'anullsrc=r=48000:cl=stereo:d=5' : 'aevalsrc=0|0.4*sin(2*PI*790*t)*gte(t\\,4.97):s=48000:d=5',
      '-af', `asetpts=PTS+(${offset}/1000)/TB`, '-c:a', 'libopus', '-c:v', 'mpeg4',
      '-threads', '1', '-avoid_negative_ts', 'disabled', file], { windowsHide: true, timeout: 20000 })
    const meta = await inspectMedia(file, { kind: 'video', ffprobe: 'ffprobe' }), c = meta.audioClock
    const samples = 240000 + Math.min(0, offset * 48)
    assert.deepEqual([c.first, c.end], [Math.max(0, offset * 48), 240000 + offset * 48])
    const h = await harness()
    t.after(h.stop)
    const id = await h.ready(await manifest(key, { items: [{ kind: 'video', ...await original(key, 'movie.mp4', await readFile(file)) }] }))
    const { catalog } = await h.page(id, { fields: ['catalog'] }), m = catalog.items[0]
    assert.equal(m.analysis.sound.samples, samples)
    assert.equal(m.analysis.sound.heard, false)
    if (c.opusTail) {
      assert.equal(m.analysis.sound.decodedSamples, samples + c.opusTail.samples - c.opusTail.keep)
      for (const proof of [undefined, { ...c.opusTail, keep: c.opusTail.keep + 1 }, { ...c.opusTail, pts: c.opusTail.pts - 1 }]) {
        const audioClock = { ...c, opusTail: proof }
        await assert.rejects(scanWave({ main: { file, meta: { ...meta, audioClock } }, audioState: 'embedded' }, { ff: 'ffmpeg' }), { code: 'AUDIO_GAP' })
      }
    }
    const span = [m.audioEnd - 0.01, m.audioEnd]
    const { levels } = await h.page(id, { fields: ['levels'], span, audioChannel: 2 })
    assert.deepEqual([levels.audioChannel, levels.samples, levels.heard], [2, 480, false])
    if (!offset) {
      const raw = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-map', '0:a', '-f', 'f64le', 'pipe:1'],
        { windowsHide: true, timeout: 20000, maxBuffer: 8 << 20 })
      for (const n of [480, 13]) {
        const pcm = Array.from({ length: n }, (_, i) => raw.readDoubleLE((samples - n + i) * 16 + 8))
        const rms = 10 * Math.log10(pcm.reduce((x, y) => x + y * y, 0) / n)
        const end = m.audioEnd, actual = n === 480 ? levels : (await h.page(id, { fields: ['levels'], span: [end - n / 48000, end], audioChannel: 2 })).levels
        assert.equal(actual.samples, n)
        assert.ok(!actual.silent && Math.abs(actual.rmsDb - rms) < 0.00001)
        assert.ok(Math.abs(actual.peakDb - 20 * Math.log10(Math.max(...pcm.map(Math.abs)))) < 0.00001)
      }
      const beyond = await h.call({ action: 'read', id, view: { fields: ['levels'], span: [span[0], m.audioEnd + 1 / 48000] } })
      assert.equal(beyond.code, 'AUDIO_GAP')
    }
    const count = h.approvals.length
    for (const [field, audioChannel] of [['levels', 3], ['levels', 0], ['timeline', 1], ['catalog', 1], ['transcript', 1.5]]) {
      const result = await h.call({ action: 'read', id, view: { fields: [field], span, audioChannel } })
      assert.equal(result.ok, false)
    }
    assert.equal(h.approvals.length, count)
  })

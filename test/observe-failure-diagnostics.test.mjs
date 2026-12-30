import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { cleanup, harness, manifest, original, root } from './observe-harness.mjs'

const { createStore } = await import('../lib/observe/store.mjs')
const { workerScan } = await import('../lib/observe/atlas.mjs')
const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0)

function fixture() {
  const lifetime = new AbortController(), access = new AbortController()
  const auth = { owner: 'failure-owner', revision: access.signal }
  let done, seq = 0
  const jobs = { start({ run }) { const id = 'failure-job-' + (++seq); done = run({ id, updateProgress() {} }).done; return id } }
  return { lifetime, access, auth, jobs, async open(store, task, extra = {}) {
    await store.start({ ...auth, jobs, metrics: true, timings: { approval: 4, setup: 5, preflight: 6 }, task, ...extra })
    return done
  } }
}

test('unknown analysis failures are classified by phase and retained only as safe summaries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vlens-diagnostics-'))
  const f = fixture()
  const store = createStore({ root: dir, lifetime: f.lifetime.signal })
  t.after(async () => { await store.dispose(); await rm(dir, { recursive: true, force: true }) })
  const auth = f.auth; const secret = 'private-fixture-value-9f3a'
  const run = (task, extra) => f.open(store, task, extra)
  let out = await run(async ({ progress }) => { progress('FETCHING'); progress('INSPECTING'); progress('VERIFYING'); progress('ANALYZING'); throw Object.assign(new Error(secret), { code: 'ERR_UNKNOWN_ANALYSIS' }) })
  assert.equal(out.status, 'failed'); assert.match(out.detail, /^ANALYSIS_FAILED · ANALYZING \d+ ms \/ 任务 \d+ ms$/); assert.ok(!out.detail.includes('DOWNLOAD_FAILED'))
  let rows = store.failures(auth); assert.equal(rows.length, 1)
  assert.ok(rows[0].jobId.startsWith('failure-job-')); assert.deepEqual([rows[0].state, rows[0].phase, rows[0].code], ['failed', 'ANALYZING', 'ANALYSIS_FAILED'])
  assert.equal(rows[0].diagnostic, 'ANALYSIS_FAILED'); assert.ok(rows[0].elapsedMs.approval >= 4 && rows[0].elapsedMs.job >= 0)
  assert.ok(!JSON.stringify(rows).includes(secret) && !JSON.stringify(out).includes(secret))
  assert.deepEqual(store.list(auth), [])
  await assert.rejects(store.withMedia({ ...auth, id: rows[0].jobId }, () => assert.fail()), { code: 'NOT_FOUND' })
  assert.deepEqual(store.failures({ ...auth, owner: 'other' }), [])
  assert.deepEqual(store.failures({ ...auth, revision: new AbortController().signal }), [])
  const atInspect = await run(async ({ progress }) => { progress('FETCHING'); progress('INSPECTING'); throw new Error(secret) })
  assert.match(atInspect.detail, /^ANALYSIS_FAILED · INSPECTING /)
  const atFetch = await run(async ({ progress }) => { progress('FETCHING'); throw new Error(secret) })
  assert.match(atFetch.detail, /^DOWNLOAD_FAILED · FETCHING /)
  assert.equal(store.failures(auth).length, 3)
  const known = await run(async ({ progress }) => { progress('FETCHING'); progress('INSPECTING'); throw Object.assign(new Error(secret), { code: 'SOURCE_RESTRICTED' }) })
  assert.match(known.detail, /^SOURCE_RESTRICTED · INSPECTING /)
  assert.equal(store.failures(auth).length, 4)
})

test('worker startup and worker error events become safe analysis failures', async () => {
  const signal = new AbortController().signal
  for (const [systemCode, reason] of [['ERR_WORKER_INIT_FAILED', 'WORKER_INIT'], ['ENOMEM', 'WORKER_MEMORY']]) {
    await assert.rejects(workerScan({ main: {} }, 'ffmpeg', 0, signal, undefined, undefined, () => {
      throw Object.assign(new Error('C:/private/worker-path ' + systemCode), { code: systemCode })
    }), e => e.code === 'ANALYSIS_FAILED' && e.diagnostic?.reason === reason && !JSON.stringify(e).includes('private'))
    const fake = new EventEmitter(); fake.postMessage = () => {}
    const pending = workerScan({ main: {} }, 'ffmpeg', 0, signal, undefined, undefined, () => fake)
    queueMicrotask(() => { fake.emit('error', Object.assign(new Error('private-worker-message'), { code: systemCode })); fake.emit('exit', 1) })
    await assert.rejects(pending, e => e.code === 'ANALYSIS_FAILED' && e.diagnostic?.reason === reason && !JSON.stringify(e).includes('private'))
  }
})

test('real analysis failure keeps list/read/open diagnostics without retaining the media', { skip: missing && 'FFmpeg/ffprobe required' }, async t => {
  const file = join(root, 'gap.mp4')
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:r=25:d=1.8', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=1.8', '-af', 'asetpts=PTS+if(between(T\\,0.68\\,0.85)\\,0.005/TB\\,0)', '-c:v', 'mpeg4', '-c:a', 'aac', file], { windowsHide: true, timeout: 30000 })
  const video = await original('gapfail', 'v.mp4', await readFile(file))
  const source = await manifest('gapfail', { items: [{ ...video, kind: 'video' }] })
  const h = await harness(); t.after(h.stop)
  const id = await h.start(source)
  const outcome = await h.jobs.get(id).done
  assert.equal(outcome.status, 'failed')
  assert.match(outcome.detail, /^AUDIO_GAP item=1 .*ANALYZING \d+ ms \/ 任务 \d+ ms$/)
  assert.ok(!outcome.detail.includes('DOWNLOAD_FAILED'))
  const listed = JSON.parse((await h.call({ action: 'list' })).message)
  const failed = listed.find(row => row.jobId === id)
  assert.deepEqual([failed?.state, failed?.phase, failed?.code], ['failed', 'ANALYZING', 'AUDIO_GAP'])
  assert.ok(failed.elapsedMs && failed.elapsedMs.job >= 0)
  const read = await h.call({ action: 'read', id })
  assert.equal(read.code, 'NOT_FOUND'); assert.match(read.message, /AUDIO_GAP/)
  assert.equal(h.saved.size, 0)
})
after(cleanup)

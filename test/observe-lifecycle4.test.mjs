// RC4 lifecycle regression: unavailable sources, bounded writes, watchdogs and
// index/lease accounting, all in the test's own temp directory. No network.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const temp = await mkdtemp(join(tmpdir(), 'vlens-lifecycle4-'))
Object.assign(process.env, { DSH_HOME: join(temp, 'home'), VLENS_WORK_DIR: join(temp, 'work'), TEMP: temp, TMP: temp,
  VLENS_NO_AUTOPRUNE: '1', PYTHONDONTWRITEBYTECODE: '1' })
after(() => rm(temp, { recursive: true, force: true, maxRetries: 5 }))

const { createStore } = await import('../lib/observe/store.mjs')
const { ingest } = await import('../lib/observe/ingest.mjs')
const { inboxPlan } = await import('../lib/observe/local.mjs')

const MiB = 1024 ** 2, GiB = 1024 * MiB
const sha = data => createHash('sha256').update(data).digest('hex')
const hasFfmpeg = ['ffmpeg', 'ffprobe'].every(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status === 0)

function fixture(t, { onProgress, memory } = {}) {
  const path = join(temp, randomUUID()), lifetime = new AbortController()
  const memoryInfo = memory ?? { total: 16 * GiB, available: 8 * GiB }
  const store = createStore({ root: path, lifetime: lifetime.signal, measureMemory: () => memoryInfo,
    measureVolume: () => ({ bsize: 1n, blocks: BigInt(32 * GiB), bavail: BigInt(9 * GiB + 512 * MiB) }) })
  t.after(() => store.dispose())
  const auth = { owner: 'offline', revision: lifetime.signal }
  const registry = new Map()
  let hooks
  const jobs = { start(spec) {
    const id = randomUUID()
    hooks = spec.run({ id, updateProgress: stage => onProgress?.(stage, hooks) })
    registry.set(id, hooks)
    return id
  } }
  return { store, auth, path, async start(task, indexLimit = 2 * GiB) {
    const { jobId } = await store.start({ ...auth, jobs, task, indexLimit })
    return registry.get(jobId)
  }, quote: bytes => store.quote(bytes, lifetime.signal), async state() {
    return { dirs: (await readdir(path).catch(() => [])).length, rows: store.list(auth).length,
      limit: await store.quote(1, lifetime.signal).then(value => value.indexLimit, error => error.code) }
  } }
}

// An in-memory original whose response is byte-bounded like a real resource.
function streamed(bytes, fill = 0) {
  const chunk = Buffer.alloc(256 * 1024, fill)
  const digest = createHash('sha256')
  for (let left = bytes; left > 0; left -= chunk.length) digest.update(left >= chunk.length ? chunk : chunk.subarray(0, left))
  return { bytes, sha256: digest.digest('hex'), async open() {
    let sent = 0
    return new Response(new ReadableStream({ pull(control) {
      if (sent >= bytes) { control.close(); return }
      const take = Math.min(chunk.length, bytes - sent)
      sent += take
      control.enqueue(Buffer.from(chunk.subarray(0, take)))
    } }), { headers: { 'content-length': String(bytes) } })
  } }
}

function bufferedObject(buffer) {
  return { bytes: buffer.length, sha256: sha(buffer), async open() {
    let offset = 0
    return new Response(new ReadableStream({ pull(control) {
      if (offset >= buffer.length) { control.close(); return }
      control.enqueue(buffer.subarray(offset, offset + 16 * 1024))
      offset += 16 * 1024
    } }), { headers: { 'content-length': String(buffer.length) } })
  } }
}

function preparedFor(object, kind = 'video') {
  return { plan: { platform: 'attachment', version: 'lifecycle-4', items: [{ kind, quality: 'fixture', object }] },
    bytes: object.bytes, missing: [], budget: { media: object.bytes, metadata: 0, requests: 0, transferring: true }, text: { rows: [] } }
}

test('an unavailable inbox source reports NOT_FOUND; a malformed manifest reports INVALID_INPUT', async () => {
  const inbox = join(temp, 'inbox'), signal = new AbortController().signal
  await mkdir(inbox, { recursive: true })
  await assert.rejects(inboxPlan('inbox:absent', inbox, signal), { code: 'NOT_FOUND' })
  await assert.rejects(inboxPlan('inbox:absent', join(inbox, 'no-root'), signal), { code: 'NOT_FOUND' })
  await mkdir(join(inbox, 'empty'))
  await assert.rejects(inboxPlan('inbox:empty', inbox, signal), { code: 'NOT_FOUND' })
  await mkdir(join(inbox, 'broken'))
  await writeFile(join(inbox, 'broken', 'manifest.json'), '{broken')
  await assert.rejects(inboxPlan('inbox:broken', inbox, signal), { code: 'INVALID_INPUT' })
  await mkdir(join(inbox, 'missing'))
  await writeFile(join(inbox, 'missing', 'manifest.json'),
    JSON.stringify({ items: [{ kind: 'video', file: 'gone.mp4', sha256: 'a'.repeat(64) }] }))
  await assert.rejects(inboxPlan('inbox:missing', inbox, signal), { code: 'NOT_FOUND' })
  await assert.rejects(inboxPlan('inbox:absent', undefined, signal), { code: 'UNSUPPORTED_SOURCE' })
})

test('ENOSPC after acknowledged and partial writes fails safely and returns every reservation', async t => {
  const f = fixture(t)
  assert.equal((await f.quote(1)).indexLimit, 2 * GiB)
  const proto = fs.WriteStream.prototype, nativeWrite = proto._write, nativeWritev = proto._writev
  let limit = 34 * MiB + 128 * 1024, partial = 0
  const full = () => Object.assign(new Error('full'), { code: 'ENOSPC' })
  function writeLimited(data, encoding, callback) {
    if (limit !== null) {
      const room = limit - this.bytesWritten
      if (room < data.length) {
        if (room <= 0) return callback(full())
        partial = room
        return nativeWrite.call(this, data.subarray(0, room), encoding, error => callback(error || full()))
      }
    }
    return nativeWrite.call(this, data, encoding, callback)
  }
  proto._write = writeLimited
  proto._writev = function (chunks, callback) {
    if (limit === null) return nativeWritev.call(this, chunks, callback)
    let i = 0
    const step = () => {
      if (i >= chunks.length) return callback()
      const { chunk, encoding } = chunks[i++]
      writeLimited.call(this, chunk, encoding, error => error ? callback(error) : step())
    }
    step()
  }
  try {
    const job = await f.start(ctx => ingest(preparedFor(streamed(40 * MiB)), ctx, {}))
    assert.deepEqual(await job.done, { status: 'failed', detail: 'SPACE_LIMIT' })
    assert.equal(partial, 128 * 1024)
  } finally { limit = null; proto._write = nativeWrite; proto._writev = nativeWritev }
  assert.deepEqual(await f.state(), { dirs: 0, rows: 0, limit: 2 * GiB })
})

test('duplicate and late hold-index callbacks cannot refund or double-charge retained memory', async t => {
  const f = fixture(t)
  let commit, context
  const job = await f.start(async ctx => {
    context = ctx
    await ctx.reserve(1)
    commit = ctx.holdIndex(GiB, 32 * MiB)
    commit(64 * MiB)
    assert.throws(() => commit(64 * MiB), { code: 'INDEX_LIMIT' })
    return {}
  })
  const outcome = await job.done
  assert.equal(outcome.status, 'completed')
  assert.equal((await f.quote(1)).indexLimit, 2 * GiB - 64 * MiB)
  assert.throws(() => commit(64 * MiB), { code: 'INDEX_LIMIT' })
  assert.throws(() => context.holdIndex(1), { code: 'INDEX_LIMIT' })
  assert.equal((await f.quote(1)).indexLimit, 2 * GiB - 64 * MiB)
  await f.store.release({ ...f.auth, id: JSON.parse(outcome.result).mediaId })
  assert.deepEqual(await f.state(), { dirs: 0, rows: 0, limit: 2 * GiB })
})

test('a worker peak reservation is returned on commit even when its callback is never invoked', async t => {
  const memory = { total: 16 * GiB, available: 2 * GiB }
  const f = fixture(t, { memory })
  assert.equal((await f.quote(1)).indexLimit, 448 * MiB)
  const job = await f.start(async ctx => {
    await ctx.reserve(1)
    ctx.holdIndex(256 * MiB, 32 * MiB) // worker peak reserved; no retained amount reported
    return {}
  }, (await f.quote(1)).indexLimit)
  const outcome = await job.done
  assert.equal(outcome.status, 'completed', outcome.detail)
  assert.equal((await f.quote(1)).indexLimit, 448 * MiB)
  await f.store.release({ ...f.auth, id: JSON.parse(outcome.result).mediaId })
  assert.deepEqual(await f.state(), { dirs: 0, rows: 0, limit: 448 * MiB })
})

test('cancelling from inside the FETCHING progress callback kills the job and rolls everything back', async t => {
  const stages = []
  const f = fixture(t, { onProgress: (stage, hooks) => { stages.push(stage); if (stage === 'FETCHING') hooks.cancel() } })
  const job = await f.start(ctx => ingest(preparedFor(streamed(8 * MiB)), ctx, {}))
  assert.deepEqual(await job.done, { status: 'killed' })
  assert.deepEqual(stages, ['FETCHING'])
  assert.deepEqual(await f.state(), { dirs: 0, rows: 0, limit: 2 * GiB })
})

test('a stalled body hits the idle watchdog as OPEN_TIMEOUT and releases its reservation', async t => {
  const f = fixture(t)
  const nativeSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const timer = nativeSetTimeout(fn, ms === 120_000 ? 250 : ms, ...rest)
    if (ms === 120_000) timer._idleTimeout = 250
    return timer
  }
  const keep = setInterval(() => {}, 1000)
  try {
    const stalled = { bytes: MiB, sha256: '0'.repeat(64), async open() {
      let pulled = 0
      return new Response(new ReadableStream({
        pull(control) {
          if (pulled++ < 2) { control.enqueue(Buffer.alloc(1024)); return }
          return new Promise(() => {}) // no more bytes and no close
        }, cancel() {},
      }), { headers: { 'content-length': String(MiB) } })
    } }
    const job = await f.start(ctx => ingest(preparedFor(stalled), ctx, {}))
    assert.deepEqual(await job.done, { status: 'failed', detail: 'OPEN_TIMEOUT' })
  } finally { globalThis.setTimeout = nativeSetTimeout; clearInterval(keep) }
  assert.deepEqual(await f.state(), { dirs: 0, rows: 0, limit: 2 * GiB })
})

test('cold A/B/A: idle editions return RAM, concurrent readers share a load, tampering closes only A', { skip: !hasFfmpeg && 'FFmpeg/ffprobe required' }, async t => {
  const clip = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=10:d=1',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=1', '-c:v', 'mpeg4', '-bf', '0', '-c:a', 'aac',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { timeout: 20_000, windowsHide: true })
  const f = fixture(t)
  const start = async () => {
    const job = await f.start(ctx => ingest(preparedFor(bufferedObject(clip)), ctx, { ff: 'ffmpeg', ffprobe: 'ffprobe' }))
    const outcome = await job.done
    assert.equal(outcome.status, 'completed', outcome.detail)
    assert.equal((await f.quote(1)).indexLimit, 2 * GiB)
    return { ...f.auth, id: JSON.parse(outcome.result).mediaId }
  }
  const a = await start(), b = await start()
  const { editionKey } = await import('../lib/observe/edition-key.mjs')
  const read = (key, cb) => f.store.withMedia(key, cb)
  const check = async ({ snapshot, dir }) => {
    assert.ok((await f.quote(1)).indexLimit < 2 * GiB)
    assert.equal(snapshot.items[0].main.hash, sha(clip))
    assert.equal(snapshot.items[0].main.meta.videoClock.count, 10)
    assert.ok(snapshot.items[0].analysis)
    return { key: editionKey(snapshot), dir, version: snapshot.version }
  }
  const one = await read(a, check)
  const two = await read(b, check)
  assert.notEqual(one.key, two.key)
  await read(a, async lease => {
    assert.deepEqual(await check(lease), one)
    await read(a, other => assert.equal(other.snapshot, lease.snapshot))
  })
  assert.equal((await f.quote(1)).indexLimit, 2 * GiB)
  await writeFile(join(one.dir, '.vlens-index'), 'corrupt')
  await assert.rejects(read(a, check), { code: 'INTEGRITY_FAILED' })
  await assert.rejects(read(a, check), { code: 'NOT_FOUND' })
  assert.deepEqual(await read(b, check), two)
  await f.store.release(b)
  assert.deepEqual(await f.state(), { dirs: 0, rows: 0, limit: 2 * GiB })
})

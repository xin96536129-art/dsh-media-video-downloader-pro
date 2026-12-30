import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, test } from 'node:test'

const temp = await mkdtemp(join(tmpdir(), 'vlens-observe-store-'))
Object.assign(process.env, { DSH_HOME: join(temp, 'home'), VLENS_WORK_DIR: join(temp, 'work') })
after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }))
const moduleUrl = new URL('../lib/observe/store.mjs', import.meta.url)
const { createStore, safeCode } = await import(moduleUrl)
const gone = file => assert.rejects(stat(file), { code: 'ENOENT' })
const missing = { code: 'NOT_FOUND' }
const secret = 'fixture-not-public'
const snapshot = async ({ reserve }) => { await reserve(1); return { title: secret } }

test('24-hour hard limit includes producer time, reads cannot extend it and overlong production never publishes', async t => {
  const f = fixture(t), day = 86400000
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { mediaId } = await f.open(async task => { const data = await snapshot(task); now += day - 1000; return data })
  await f.read(mediaId, () => {})
  now += 1000
  await assert.rejects(f.read(mediaId, () => {}), missing)
  const slow = await f.start(async task => { const data = await snapshot(task); now += day; return data })
  assert.equal((await slow.done).status, 'killed')
  assert.deepEqual(f.store.list(f.auth), [])
})

// The real registry calls run synchronously, accepts only synchronous cancel
// and expects done to fulfill (even when the work fails or is killed).
function fixture(t, options = {}) {
  const lifetime = new AbortController(), access = new AbortController()
  const auth = { owner: 'agent-a', revision: access.signal }
  const root = join(temp, randomUUID())
  const store = createStore({ root, lifetime: lifetime.signal, ...options })
  t.after(() => store.dispose())
  const registry = new Map()
  const jobs = {
    start(spec) {
      assert.equal(spec.owner, auth.owner)
      const id = `${spec.kind}-${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const progress = []
      const hooks = spec.run({ id, updateProgress: line => progress.push(line) })
      assert.equal(typeof hooks.cancel, 'function')
      assert.ok(hooks.done instanceof Promise)
      registry.set(id, { ...hooks, progress, label: spec.label })
      return id
    },
  }
  async function start(task = snapshot, extra) {
    const { jobId } = await store.start({ ...auth, jobs, task, ...extra })
    return { jobId, ...registry.get(jobId) }
  }
  async function open(task, extra) {
    const { jobId, done } = await start(task, extra)
    const outcome = await done
    assert.equal(outcome.status, 'completed', outcome.detail)
    const { mediaId } = JSON.parse(outcome.result)
    assert.deepEqual(JSON.parse(outcome.result), { mediaId, ready: true })
    return { jobId, mediaId }
  }
  const read = (id, callback, extra) => store.withMedia({ ...auth, id, ...extra }, callback)
  return { store, auth, start, open, read, root, access, lifetime, registry }
}

test('rejects ownerless work, unavailable controller and stale grants before any producer work', async t => {
  const { start, registry } = fixture(t)
  let invoked = false
  const task = () => { invoked = true }
  for (const owner of ['', ' ', undefined, null, 'default']) await assert.rejects(start(task, { owner }))
  for (const revision of [undefined, AbortSignal.abort()]) await assert.rejects(start(task, { revision }))
  await assert.rejects(start(task, { jobs: undefined }), { code: 'JOB_CONTROLLER_UNAVAILABLE' })
  const jobs = { start() { throw Object.assign(new Error(secret), { code: 'JOB_OWNER_NOT_LIVE' }) } }
  await assert.rejects(start(task, { jobs }), e => e.code === 'JOB_OWNER_NOT_LIVE' && !e.message.includes(secret))
  await assert.rejects(start(task, { signal: AbortSignal.abort(secret) }))
  assert.equal(invoked, false)
  assert.equal(registry.size, 0)
})

test('only the exact owner and revision see running state, ready alias, release or contents', async t => {
  const { start, read, store, auth } = fixture(t)
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  const { jobId, done, progress, label } = await start(async ctx => {
    ctx.progress('resolving'); ctx.progress(secret)
    const result = await snapshot(ctx)
    started.resolve(); await gate.promise
    return result
  })
  const strangers = [{ owner: 'agent-b' }, { revision: new AbortController().signal }, { revision: undefined }]
  try {
    await started.promise
    await assert.rejects(read(jobId, assert.fail), { code: 'NOT_READY' })
    assert.equal(store.list(auth)[0].state, 'running')
    assert.equal(store.list(auth)[0].mediaId, undefined)
    for (const who of strangers) {
      assert.deepEqual(store.list({ ...auth, ...who }), [])
      await assert.rejects(read(jobId, assert.fail, who), missing)
    }
  } finally { gate.resolve() }
  const outcome = await done
  assert.equal(outcome.status, 'completed')
  const { mediaId } = JSON.parse(outcome.result)
  assert.notEqual(mediaId, jobId)
  assert.deepEqual(JSON.parse(outcome.result), { mediaId, ready: true })
  const listed = store.list(auth)
  assert.equal(listed[0].state, 'ready')
  assert.equal(listed[0].mediaId, mediaId)
  assert.ok(progress.includes('RESOLVING'))
  assert.ok(!JSON.stringify([listed, outcome, label, progress]).includes(secret))
  for (const who of strangers) {
    await assert.rejects(read(mediaId, assert.fail, who), missing)
    assert.deepEqual(store.list({ ...auth, ...who }), [])
    assert.equal(await store.release({ ...auth, id: mediaId, ...who }), await store.release({ ...auth, id: 'missing' }))
  }
  await store.release({ ...auth, id: jobId }) // release only accepts media ids
  for (const id of [mediaId, jobId, jobId]) {
    assert.equal(await read(id, async rec => { assert.equal(rec.mediaId, mediaId); return rec.snapshot.title }), secret)
  }
  await store.release({ ...auth, id: mediaId })
  await store.release({ ...auth, id: mediaId })
  await assert.rejects(read(jobId, assert.fail), missing)
  await assert.rejects(read(mediaId, assert.fail), missing)
})

test('kill aborts promptly but retains the slot and files until producer teardown, even if task returns success', async t => {
  const { start, open, read, store, auth } = fixture(t, { maxJobs: 1, maxBytes: 1 })
  const started = Promise.withResolvers(), stop = Promise.withResolvers()
  const { jobId, cancel, done } = await start(async ctx => {
    const result = await snapshot(ctx)
    await writeFile(join(ctx.dir, 'partial'), 'x')
    started.resolve(ctx); await stop.promise
    return result
  })
  const { signal, dir } = await started.promise
  let finished = false
  done.then(() => { finished = true })
  try {
    assert.equal(cancel(secret), undefined); cancel()
    assert.ok(signal.aborted)
    await assert.rejects(read(jobId, assert.fail), missing)
    await assert.rejects(start(), { code: 'JOB_LIMIT_REACHED' })
    assert.deepEqual(store.list(auth), [])
    assert.equal(await readFile(join(dir, 'partial'), 'utf8'), 'x')
    assert.equal(finished, false)
  } finally { stop.resolve() }
  const outcome = await done
  assert.equal(outcome.status, 'killed')
  assert.ok(!JSON.stringify(outcome).includes(secret))
  await gone(dir)
  await open()
})

test('aborting the caller, owner generation or host before commit never publishes a handle', async t => {
  for (const source of ['call', 'access', 'lifetime']) {
    const f = fixture(t), call = new AbortController()
    const controller = source === 'call' ? call : f[source]
    const { done, jobId } = await f.start(async ctx => {
      const result = await snapshot(ctx)
      controller.abort(secret)
      return result
    }, { signal: call.signal })
    assert.equal((await done).status, 'killed')
    assert.deepEqual(f.store.list(f.auth), [])
    await assert.rejects(f.read(jobId, assert.fail), missing)
    assert.deepEqual(await readdir(f.root), [])
  }
})

test('post-commit caller cancellation cannot revoke the version; individual reads still honor their caller', async t => {
  const { open, read } = fixture(t)
  const openCall = new AbortController(), readCall = new AbortController()
  const { mediaId } = await open(snapshot, { signal: openCall.signal })
  openCall.abort()
  await assert.rejects(read(mediaId, async ({ signal }) => {
    readCall.abort()
    assert.ok(signal.aborted)
    return secret
  }, { signal: readCall.signal }), { code: 'CANCELLED' })
  for (const code of ['RECEIVER_CHANGED', 'INVALID_CURSOR', 'ASR_MODEL_MISSING', 'PRIVATE_INFORMATION']) {
    const expected = code === 'PRIVATE_INFORMATION' ? 'READ_FAILED' : code
    await assert.rejects(read(mediaId, async () => { throw Object.assign(new Error(secret), { code }) }),
      e => e.code === expected && !e.message.includes(secret))
  }
  assert.equal(await read(mediaId, async rec => rec.snapshot.title), secret)
})

test('revocation seals new reads, aborts both leases, waits for the last, and rejects late results', async t => {
  for (const source of ['release', 'access', 'lifetime']) {
    const { open, store, auth, read, access, lifetime } = fixture(t)
    const { mediaId, jobId } = await open()
    const leases = [mediaId, jobId].map(id => {
      const started = Promise.withResolvers(), gate = Promise.withResolvers()
      const finished = assert.rejects(read(id, async rec => {
        started.resolve(rec); await gate.promise
        return secret
      }), missing)
      return { gate, started, finished }
    })
    const [a, b] = await Promise.all(leases.map(l => l.started.promise))
    let cleanup
    try {
      if (source === 'release') cleanup = store.release({ ...auth, id: mediaId })
      else {
        const controller = source === 'lifetime' ? lifetime : access
        controller.abort()
        cleanup = source === 'lifetime' ? store.dispose() : store.prune()
      }
      assert.ok(a.signal.aborted && b.signal.aborted)
      await assert.rejects(read(jobId, assert.fail), missing)
      leases[0].gate.resolve(); await leases[0].finished
      assert.ok((await stat(b.dir)).isDirectory())
    } finally { leases.forEach(l => l.gate.resolve()) }
    await Promise.all([cleanup, ...leases.map(l => l.finished)])
    await gone(a.dir)
  }
})

test('fixed TTL from publication, not last access, blocks new reads and honors a live lease', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { store, open, auth, read } = fixture(t, { ttlMs: 30_000 })
  const { jobId } = await open(async ctx => { now += 60_000; return snapshot(ctx) })
  now += 29_999
  const started = Promise.withResolvers(), gate = Promise.withResolvers()
  const finished = assert.rejects(read(jobId, async rec => { started.resolve(rec); await gate.promise }), missing)
  const { dir, signal } = await started.promise
  try {
    now++
    await store.prune()
    assert.ok(signal.aborted)
    assert.deepEqual(store.list(auth), [])
    await assert.rejects(read(jobId, assert.fail), missing)
    assert.ok((await stat(dir)).isDirectory())
  } finally { gate.resolve() }
  await finished
  await gone(dir)
})

test('atomic byte/concurrency admission, no double reservations and no quota refund before release', async t => {
  const { start, open, store, auth } = fixture(t, { maxBytes: 3, maxJobs: 2 })
  const both = Promise.withResolvers()
  let n = 0
  const task = async ({ reserve }) => {
    if (++n === 2) both.resolve()
    await both.promise; await reserve(2)
    return {}
  }
  const outcomes = await Promise.all([start(task), start(task)].map(async a => (await a).done))
  assert.deepEqual(outcomes.map(r => r.status).sort(), ['completed', 'failed'])
  assert.equal(outcomes.find(r => r.status === 'failed').detail, 'SPACE_LIMIT')
  const { mediaId } = JSON.parse(outcomes.find(r => r.status === 'completed').result)
  assert.equal((await (await start(task)).done).detail, 'SPACE_LIMIT')
  await store.release({ ...auth, id: mediaId })
  for (const invalid of [NaN, -1, 0, 1.5, Infinity, Number.MAX_SAFE_INTEGER]) {
    const { done } = await start(async ({ reserve }) => { await reserve(invalid); return {} })
    assert.equal((await done).status, 'failed')
  }
  assert.equal((await (await start(async () => ({}))).done).status, 'failed')
  const double = await start(async ({ reserve }) => { await reserve(1); await reserve(1); return {} })
  assert.equal((await double.done).status, 'failed')
  await open(async ({ reserve }) => { await reserve(3); return {} })
})

test('failed transfers and malformed errors produce only safe diagnostics and no readable entries', async t => {
  const { start, read, root } = fixture(t)
  for (const code of ['INTEGRITY_FAILED', secret, 'PRIVATE_INFORMATION', undefined]) {
    const { done, jobId } = await start(async ctx => {
      await snapshot(ctx)
      throw Object.assign(new Error(secret), { code })
    })
    const outcome = await done
    assert.equal(outcome.status, 'failed')
    assert.ok(!JSON.stringify(outcome).includes(secret))
    assert.notEqual(outcome.detail, 'PRIVATE_INFORMATION')
    if (code === 'INTEGRITY_FAILED') assert.equal(outcome.detail, code)
    await assert.rejects(read(jobId, assert.fail), missing)
    assert.deepEqual(await readdir(root), [])
  }
})

test('shared code allowlist and failure notices expose at most a bounded one-based item number', async t => {
  const { start } = fixture(t)
  for (const code of ['NOT_READY', 'CLEANUP_PENDING', 'APPROVAL_CANCELLED', 'DELIVERY_LIMIT']) {
    assert.equal(safeCode({ code }), code)
  }
  assert.equal(safeCode({ code: secret }, 'DELIVERY_FAILED'), 'DELIVERY_FAILED')
  assert.equal(safeCode({ get code() { throw Error(secret) } }, secret), 'OPERATION_FAILED')
  for (const item of [1, 100, 0, -1, 3.5, 101, '1', secret]) {
    const { done } = await start(async () => { throw { code: 'MISSING_REQUIRED', item } })
    const expected = [1, 100].includes(item) ? `MISSING_REQUIRED item=${item}` : 'MISSING_REQUIRED'
    assert.deepEqual(await done, { status: 'failed', detail: expected })
  }
  const { done } = await start(async () => { throw { code: 'ACCESS_DENIED', item: 1 } })
  assert.deepEqual(await done, { status: 'failed', detail: 'ACCESS_DENIED' })
})

test('restart removes only marked directories from a dead local owner, not peers or unknown paths', async t => {
  const { store, open, read, root } = fixture(t)
  const { jobId } = await open()
  const live = await read(jobId, async ({ dir }) => dir)
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { createStore } = await import(process.argv[1])
    const lifetime = new AbortController()
    const child = createStore({ root: process.argv[2], lifetime: lifetime.signal })
    let done
    const jobs = { start({ run }) { done = run({ id: 'job-child', updateProgress() {} }).done; return 'job-child' } }
    await child.start({ jobs, owner: 'child', revision: lifetime.signal, task: async ({ reserve }) => { await reserve(1); return {} } })
    if ((await done).status !== 'completed') process.exitCode = 1
  `, moduleUrl.href, root], { timeout: 15_000, stdio: 'ignore' })
  assert.equal(child.status, 0)
  const dirs = await readdir(root)
  assert.equal(dirs.length, 2)
  const dead = dirs.find(name => name !== basename(live))
  const copy = join(root, dead.replace(/[\da-f-]{36}$/, randomUUID()))
  assert.notEqual(copy, join(root, dead))
  await mkdir(copy)
  const [marker] = await readdir(join(root, dead))
  await writeFile(join(copy, marker), await readFile(join(root, dead, marker)))
  await store.prune()
  await gone(join(root, dead))
  assert.ok((await stat(copy)).isDirectory())
  assert.equal(await read(jobId, async ({ dir }) => dir), live)
})

test('a changed marker or substituted directory never authorizes reads or recursive deletion', async t => {
  const { store, read, open, auth } = fixture(t)
  const first = await open(), second = await open()
  const dir = await read(first.jobId, async rec => rec.dir)
  const other = await read(second.jobId, async rec => rec.dir)
  const [marker] = await readdir(dir)
  await writeFile(join(dir, marker), 'damaged')
  await assert.rejects(read(first.jobId, assert.fail), missing)
  await store.release({ ...auth, id: first.mediaId })
  assert.ok((await stat(dir)).isDirectory())
  const original = join(temp, randomUUID())
  await rename(other, original)
  await symlink(original, other, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(read(second.jobId, assert.fail), missing)
  await store.release({ ...auth, id: second.mediaId })
  await store.prune()
  assert.ok((await stat(join(original, marker))).isFile())
})

test('a symlinked parent never receives workspace data', async t => {
  const backing = await mkdtemp(join(temp, 'external-')), root = join(temp, randomUUID())
  await symlink(backing, root, process.platform === 'win32' ? 'junction' : 'dir')
  const { start } = fixture(t, { root })
  const { done } = await start(assert.fail)
  assert.deepEqual(await done, { status: 'failed', detail: 'STORAGE_UNAVAILABLE' })
  assert.deepEqual(await readdir(backing), [])
})

test('only a first authorized release reports deferred cleanup; quota stays charged until proof is restored', async t => {
  const { open, read, start, auth, store } = fixture(t, { maxBytes: 1 })
  const { jobId, mediaId } = await open()
  const dir = await read(jobId, async rec => rec.dir)
  const [name] = await readdir(dir)
  const marker = join(dir, name), original = await readFile(marker)
  await writeFile(marker, 'damaged')
  const release = owner => store.release({ ...auth, id: mediaId, owner })
  assert.equal(await release('agent-b'), undefined)
  await assert.rejects(release(auth.owner), { code: 'CLEANUP_PENDING' })
  assert.equal(await release(auth.owner), undefined)
  assert.equal(await release('agent-b'), undefined)
  await assert.rejects(read(jobId, assert.fail), missing)
  assert.equal((await store.prune()).retained, 1)
  assert.equal((await (await start()).done).detail, 'SPACE_LIMIT')
  await writeFile(marker, original)
  assert.equal((await store.prune()).retained, 0)
  await gone(dir)
  await open()
})

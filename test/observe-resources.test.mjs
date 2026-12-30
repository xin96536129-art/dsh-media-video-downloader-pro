import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { root, cleanup } from './observe-harness.mjs'

after(cleanup)
const { diskRoom, ioTime, memoryRoom, openCeiling, rasterTime, scratch, stagingTime } = await import('../lib/observe/resources.mjs')
const { createStore } = await import('../lib/observe/store.mjs')
const { ingest, resolvePlan } = await import('../lib/observe/ingest.mjs')
const MiB = 1024 ** 2, GiB = 1024 * MiB
const volume = bytes => ({ bsize: 1n, blocks: BigInt(32 * GiB), bavail: BigInt(bytes + 512 * MiB) })
const failed = detail => ({ status: 'failed', detail })

function fixture(t, disk = { room: 9 * GiB }, memory = { total: 16 * GiB, available: 8 * GiB }) {
  const path = join(root, randomUUID()), signal = new AbortController().signal
  const store = createStore({ root: path, lifetime: signal, measureMemory: () => memory,
    measureVolume: (dir, preview) => disk.probe ? disk.probe(dir, preview) : volume(disk.room) })
  t.after(() => store.dispose())
  const auth = { owner: 'offline', revision: signal }
  const quote = bytes => store.quote(bytes, signal)
  async function start(task, indexLimit) {
    let job
    const jobs = { start({ run }) {
      const id = randomUUID()
      job = run({ id, updateProgress() {} })
      return id
    } }
    await store.start({ ...auth, task, jobs, indexLimit })
    return job
  }
  const release = outcome => store.release({ ...auth, id: JSON.parse(outcome.result).mediaId })
  return { quote, start, release, path, list: () => store.list(auth) }
}

function attachment(bytes, readFileStream = assert.fail, name = 'original.mp4') {
  const signal = new AbortController().signal, attachmentId = 'sha256:' + 'f'.repeat(64)
  const ref = { type: 'file', attachment: { bytes, name, attachmentId } }
  const session = { surface: { nodes: [1] }, isOwnSeq: () => true,
    readEvents: () => [{ type: 'user/message', data: { source: { kind: 'user' }, content: [ref] } }] }
  return resolvePlan('attachment:' + attachmentId, { signal, session, attachments: { readFileStream } })
}

test('large video and audio pass planning, not unknown lengths, unsafe arithmetic or oversized stills', async () => {
  for (const name of ['film.mp4', 'sound.flac']) {
    const plan = await attachment(13 * GiB + 1, assert.fail, name)
    assert.equal(plan.bytes, 13 * GiB + 1)
    assert.equal(plan.budget.media, plan.bytes)
  }
  for (const bytes of [undefined, 0, -1, 3.5, Infinity, Number.MAX_SAFE_INTEGER - scratch + 1]) {
    await assert.rejects(attachment(bytes), { code: 'INTEGRITY_FAILED' })
  }
  await assert.rejects(attachment(64 * MiB + 1, assert.fail, 'still.png'), { code: 'MEDIA_LIMIT' })
})

test('byte-based backpressure prevents a blocked writer from queuing an entire attachment', async () => {
  let produced = 0
  const plan = await attachment(128 * MiB, async function* () {
    const chunk = Buffer.alloc(256 * 1024)
    for (let n = 0; n < 512; n++) { produced++; yield chunk }
  })
  const response = await plan.plan.items[0].object.open(new AbortController().signal)
  try {
    await setImmediate()
    assert.ok(produced > 0 && produced <= 8, `queued ${produced} chunks`)
  } finally { await response.body.cancel() }
})

test('disk reserve scales by volume, uses bavail and stays precise above 2^53', () => {
  assert.deepEqual(diskRoom(volume(8)), { margin: 512 * MiB, room: 8n })
  const middle = diskRoom({ bsize: 4096n, blocks: 100n << 18n, bavail: 1n << 18n })
  assert.deepEqual(middle, { margin: GiB, room: 0n })
  const huge = diskRoom({ bsize: 4096n, blocks: 2n ** 48n, bavail: 2n ** 46n + 1n })
  assert.equal(huge.margin, 8 * GiB)
  assert.equal(huge.room, 2n ** 58n + 4096n - BigInt(8 * GiB))
  assert.throws(() => diskRoom({ ...volume(7), bsize: 0n }), { code: 'STORAGE_UNAVAILABLE' })
})

test('approval is only an estimate: recheck the exact volume and refuse before reading', async t => {
  const seen = [], f = fixture(t, { probe: (dir, preview) => {
    seen.push([dir, preview]); return volume(preview ? 8 * GiB : 7 * GiB)
  } })
  const plan = await attachment(7 * GiB)
  const q = await f.quote(plan.bytes + scratch)
  assert.ok(q.indexLimit > 384 * MiB)
  assert.deepEqual(await (await f.start(task => ingest(plan, task, {}), q.indexLimit)).done, failed('SPACE_LIMIT'))
  assert.equal(seen[0][0], f.path)
  assert.ok(seen[1][0].startsWith(join(f.path, 'observe-v1-')))
  assert.deepEqual(seen.map(([, p]) => p), [true, false])
  assert.deepEqual(await readdir(f.path), [])
  assert.deepEqual(f.list(), [])
})

test('unavailable storage never grants an unlimited estimate or exposes its error', async t => {
  const f = fixture(t, { probe() { throw new Error('private-location') } })
  await assert.rejects(f.quote(1), { code: 'STORAGE_UNAVAILABLE' })
  const job = await f.start(async ({ reserve }) => { await reserve(1); return {} })
  assert.deepEqual(await job.done, failed('STORAGE_UNAVAILABLE'))
  assert.deepEqual(await readdir(f.path), [])
})

test('serialized reservations prevent double grants; written and retained bytes are not charged twice', async t => {
  const disk = { room: 9 * GiB }, f = fixture(t, disk)
  const wait = Promise.withResolvers(), writing = Promise.withResolvers()
  const first = await f.start(async ({ reserve, checkpoint }) => {
    await reserve(7 * GiB + scratch)
    disk.room -= 5 * GiB
    await checkpoint(5 * GiB)
    writing.resolve()
    await wait.promise
    disk.room -= 2 * GiB
    await checkpoint(2 * GiB)
    return {}
  })
  await writing.promise
  try {
    await f.quote(2 * GiB - scratch)
    await assert.rejects(f.quote(2 * GiB - scratch + 1), { code: 'SPACE_LIMIT' })
    const second = await f.start(async ({ reserve }) => { await reserve(2 * GiB); return {} })
    assert.deepEqual(await second.done, failed('SPACE_LIMIT'))
  } finally { wait.resolve() }
  const ready = await first.done
  assert.equal(ready.status, 'completed')
  await f.quote(2 * GiB)
  await f.release(ready)
  disk.room += 7 * GiB
  await f.quote(9 * GiB)
})

test('two simultaneous 7 GiB writers do not oversell 9 GiB; cancel rolls back disk and index', async t => {
  const f = fixture(t), winner = Promise.withResolvers(), lost = Promise.withResolvers()
  const start = id => f.start(async ({ reserve, holdIndex, signal }) => {
    try { await reserve(7 * GiB) } catch (err) { lost.resolve(id); throw err }
    holdIndex(GiB, 32 * MiB)
    winner.resolve(id)
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    signal.throwIfAborted()
  })
  const jobs = await Promise.all([start(0), start(1)])
  const a = await winner.promise, b = await lost.promise
  assert.notEqual(a, b)
  assert.deepEqual(await jobs[b].done, failed('SPACE_LIMIT'))
  assert.equal((await f.quote(1)).indexLimit, GiB)
  jobs[a].cancel()
  assert.equal((await jobs[a].done).status, 'killed')
  assert.equal((await f.quote(9 * GiB)).indexLimit, 2 * GiB)
  assert.deepEqual(await readdir(f.path), [])
})

test('a real stream stops mid-write on a disk drop; unpublished bytes are reclaimed', async t => {
  let samples = 0, read = 0
  const disk = { probe: () => volume(++samples === 1 ? GiB : 0) }
  const f = fixture(t, disk)
  const plan = await attachment(80 * MiB, async function* () {
    const chunk = Buffer.alloc(MiB)
    for (; read < 80; read++) yield chunk
  })
  assert.deepEqual(await (await f.start(task => ingest(plan, task, {}))).done, failed('SPACE_LIMIT'))
  assert.ok(read >= 32 && read < 80)
  assert.equal(samples, 2)
  assert.deepEqual(await readdir(f.path), [])
  assert.deepEqual(f.list(), [])
  disk.probe = () => volume(GiB)
  await f.quote(GiB)
})

test('approved length still pins a stream: both truncation and growth fail before decoding', async t => {
  const f = fixture(t)
  for (const bytes of [15, 17]) {
    const plan = await attachment(16, async function* () { yield Buffer.alloc(bytes) })
    const result = await (await f.start(task => ingest(plan, task, {}))).done
    assert.deepEqual(result, failed('INTEGRITY_FAILED item=1'))
    assert.deepEqual(await readdir(f.path), [])
  }
})

test('use live memory AND the approved ceiling, reserve worker peak, return excess and release retained indexes', async t => {
  const mem = { total: 16 * GiB, available: 2 * GiB }, f = fixture(t, undefined, mem)
  const { indexLimit } = await f.quote(1)
  assert.equal(indexLimit, 448 * MiB)
  const load = async (bytes, working, actual, limit) => (await f.start(async ({ reserve, holdIndex }) => {
    await reserve(1)
    holdIndex(bytes, working)(actual)
    return {}
  }, limit)).done
  mem.available = 8 * GiB
  assert.deepEqual(await load(indexLimit + 1, 0, 1, indexLimit), failed('INDEX_LIMIT'))
  const q = await f.quote(1)
  assert.equal(q.indexLimit, 2 * GiB)
  mem.available = 2 * GiB
  assert.deepEqual(await load(416 * MiB, 64 * MiB, 1, q.indexLimit), failed('INDEX_LIMIT'))
  mem.available = 8 * GiB
  const ready = await load(GiB, 80 * MiB, 512 * MiB, q.indexLimit)
  assert.equal(ready.status, 'completed')
  assert.equal((await f.quote(1)).indexLimit, 1536 * MiB)
  await f.release(ready)
  assert.equal((await f.quote(1)).indexLimit, 2 * GiB)
  mem.available = GiB
  await assert.rejects(f.quote(1), { code: 'INDEX_LIMIT' })
  assert.deepEqual(await load(1, 0, 1, q.indexLimit), failed('INDEX_LIMIT'))
  assert.throws(() => memoryRoom({ total: GiB, available: NaN }, 0, 0), { code: 'INDEX_LIMIT' })
})

test('watchdogs scale with actual file, transfer route and decoded work but cannot overflow timers', () => {
  assert.ok(stagingTime(10 * GiB, true) > stagingTime(10 * GiB, false))
  assert.ok(ioTime(10 * GiB) > ioTime(GiB))
  assert.ok(rasterTime(108000, 3110400) > 30 * 60_000)
  assert.equal(stagingTime(Number.MAX_SAFE_INTEGER, true), openCeiling)
  assert.equal(rasterTime(2_000_000, 192 * MiB), openCeiling)
})

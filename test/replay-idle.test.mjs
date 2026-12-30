import { cleanup } from './observe-harness.mjs'
import assert from 'node:assert/strict'
import { after, test } from 'node:test'

after(cleanup)
const { createReplay, replayBatch } = await import('../lib/observe/replay.mjs')

function fixture(t, idleMs) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const tick = ms => t.mock.timers.tick(ms)
  const meta = {}, file = 'fixture', state = { room: 64, decodes: 0 }
  const pool = createReplay(() => {
    if (state.room == null) throw Error('unmeasurable')
    return state.room
  }, { idleMs, now: Date.now })
  t.after(() => pool.clear())
  async function read(pts, mediaId = 'a', pending = false, allowance = 64) {
    const lease = { mediaId, signal: new AbortController().signal, snapshot: { cover: { meta, file } } }
    const page = pool.scope(lease, allowance)
    const frame = { pts, mediaType: 'raw/rgba', width: 1, height: 1, labelHeight: 0 }
    await page.read(() => replayBatch(file, meta, {}, [frame], 4, assert.fail, () => {
      state.decodes++
      frame.data = Buffer.alloc(4, pts)
      return 4
    }))
    if (!pending) page.finish(true)
    return { page, data: frame.data }
  }
  return { tick, pool, read, state }
}

test('five minutes idle evicts without another request; hits extend only their own lifetime', async t => {
  const { tick, pool, read, state } = fixture(t)
  const first = await read(1)
  await read(2, 'b')
  tick(299_999)
  assert.equal(pool.bytes, 8)
  await read(1)
  assert.equal(state.decodes, 2)
  tick(1)
  assert.equal(pool.bytes, 4)
  tick(299_999)
  assert.equal(pool.bytes, 0)
  assert.deepEqual(first.data, Buffer.alloc(4, 1))
  await read(1)
  assert.equal(state.decodes, 3)
})

test('pressure trims global LRU on reads and while quiet; failed measurement falls back to decoding', async t => {
  const { tick, pool, read, state } = fixture(t)
  await read(1)
  await read(2, 'b')
  await read(1)
  state.room = 4
  await read(1)
  assert.equal(pool.bytes, 4)
  assert.equal(state.decodes, 2)
  await read(2, 'b')
  assert.equal(state.decodes, 3)
  assert.equal(pool.bytes, 4)
  state.room = 0
  tick(30_000)
  assert.equal(pool.bytes, 0)
  state.room = 64
  await read(1)
  state.room = null
  assert.deepEqual((await read(1)).data, Buffer.alloc(4, 1))
  assert.equal(pool.bytes, 0)
  assert.equal(state.decodes, 5)
})

test('pending eviction cannot corrupt delivery or publish stale pixels over a newer page', async t => {
  const { tick, pool, read, state } = fixture(t, 10)
  const old = await read(7, 'a', true)
  tick(10)
  assert.equal(pool.bytes, 0)
  const fresh = await read(7, 'a', true)
  old.page.finish(true)
  await read(7)
  assert.equal(state.decodes, 3)
  fresh.page.finish(false)
  assert.equal(pool.bytes, 0)
  assert.deepEqual(old.data, Buffer.alloc(4, 7))
  assert.deepEqual(fresh.data, old.data)
  await read(1, 'a', false, 4)
  await read(2, 'a', false, 4)
  await read(2, 'a', false, 4)
  assert.equal(state.decodes, 5)
  assert.equal(pool.bytes, 4)
  pool.clear('a')
  tick(10)
  assert.equal(pool.bytes, 0)
})

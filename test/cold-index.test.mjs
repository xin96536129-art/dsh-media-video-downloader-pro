import assert from 'node:assert/strict'
import { mkdtemp, open, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readIndex, writeIndex } from '../lib/observe/cold-index.mjs'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'vlens-cold-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('one reservation before creation, frozen edition and shared typed views survive a cold read', async t => {
  const dir = await fixture(t), { signal } = new AbortController()
  const bits = new Uint8Array(2 ** 20 + 64)
  bits[bits.length - 1] = 123
  const points = new Float64Array(bits.buffer, 8, 4)
  points.set([0.25, -0, NaN, Infinity])
  const analysis = Object.freeze({ bits, points, keys: new Uint32Array(), cues: undefined })
  const snapshot = Object.freeze({ version: 'private-edition', items: Object.freeze([analysis]), text: '逐帧' })
  const claims = []
  const receipt = await writeIndex(dir, snapshot, signal, async bytes => {
    assert.deepEqual(await readdir(dir), [])
    claims.push(bytes)
  })
  const files = await readdir(dir)
  assert.equal(files.length, 1)
  assert.deepEqual(claims, [receipt.bytes])
  assert.equal(receipt.bytes, (await stat(join(dir, files[0]))).size)
  assert.ok(receipt.bytes < bits.length + 1024 && receipt.memory > bits.length)
  assert.ok(!JSON.stringify(receipt).includes(snapshot.version))
  const restored = await readIndex(dir, receipt, signal)
  assert.deepEqual(restored, snapshot)
  const [copy] = restored.items
  assert.ok([restored, restored.items, copy].every(Object.isFrozen))
  assert.notEqual(copy.bits.buffer, bits.buffer)
  assert.equal(copy.points.buffer, copy.bits.buffer)
  assert.equal(copy.points.byteOffset, 8)
})

test('refused reservation, abort, invalid digest or changed bytes cannot publish an index', async t => {
  const dir = await fixture(t), { signal } = new AbortController()
  const snapshot = { bits: new Uint8Array([1, 2, 3]) }
  await assert.rejects(writeIndex(dir, snapshot, signal, async () => { throw Error('quota') }), /quota/)
  assert.deepEqual(await readdir(dir), [])
  const receipt = await writeIndex(dir, snapshot, signal, async () => {})
  const invalid = { code: 'INTEGRITY_FAILED' }
  await assert.rejects(readIndex(dir, receipt, AbortSignal.abort()), { name: 'AbortError' })
  for (const key of ['headerHash', 'dataHash']) {
    await assert.rejects(readIndex(dir, { ...receipt, [key]: 'bad' }, signal), invalid)
  }
  const file = await open(join(dir, (await readdir(dir))[0]), 'r+')
  try { await file.write(Buffer.of(0), 0, 1, receipt.bytes - 1) } finally { await file.close() }
  await assert.rejects(readIndex(dir, receipt, signal), invalid)
})

import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { ReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { cleanup, harness, manifest, original, participant, root } from './observe-harness.mjs'

after(cleanup)
const { createReplay, replayBatch, replayRegion } = await import('../lib/observe/replay.mjs')

test('region masks debit the same pool as pixels; failed leases, LRU, pressure and release', async t => {
  let room = 1024, scans = 0, now = 0
  const pool = createReplay(() => room, { idleMs: 1000, now: () => now })
  t.after(() => pool.clear())
  const lease = id => ({ mediaId: id, signal: new AbortController().signal,
    snapshot: { items: [1, 2].map(item => ({ item, main: { meta: {}, file: 'sample' } })) } })
  async function read(x, { id = 'a', item = 1, allowance = 1024, peaks = true, ff = 'ff', commit = true } = {}) {
    // A fresh snapshot with new object identities on every lease.
    const current = lease(id), scope = pool.scope(current, allowance)
    const region = { sourceBox: [x, 0, 1, 1], from: 1, to: 10, peaks }
    try {
      return await scope.read(() => replayRegion(current.snapshot.items[item - 1], region, ff, () => {
        scans++
        const bits = new Uint8Array([x, 1])
        return peaks ? { bits, topSix: new Float64Array(12).fill(0.125) } : bits
      }))
    } finally { scope.finish(commit) }
  }
  await read(1, { commit: false })
  await read(1, { allowance: 97 })
  assert.equal(pool.bytes, 0)
  const cold = await read(1)
  assert.equal(scans, 3)
  cold.bits.fill(0); cold.topSix.fill(0)
  const hit = await read(1)
  assert.equal(hit.bits[0], 1); assert.equal(hit.topSix[0], 0.125)
  hit.bits.fill(0); hit.topSix.fill(0)
  assert.equal((await read(1)).bits[0], 1)
  assert.equal(scans, 3)
  assert.equal(pool.bytes, 98)
  for (let i = 2; i <= 8; i++) await read(i)
  await read(1); await read(9); await read(1)
  assert.equal(scans, 11)
  assert.equal(pool.bytes, 8 * 98)
  await read(2); await read(2, { item: 2 }); await read(2, { id: 'b' })
  assert.equal(scans, 14)
  assert.equal(pool.bytes, 10 * 98)
  pool.clear('a')
  assert.equal(pool.bytes, 98)
  await read(2, { id: 'b', peaks: false }); await read(2, { id: 'b', ff: 'other' })
  assert.equal(scans, 16)
  assert.equal(pool.bytes, 198)
  const current = lease('b'), page = pool.scope(current, 100)
  const { file, meta } = current.snapshot.items[0].main
  const frame = { pts: 1, mediaType: 'raw/rgba', labelHeight: 0 }
  await page.read(() => replayBatch(file, meta, {}, [frame], 4, assert.fail, () => {
    frame.data = Buffer.alloc(4)
    return 4
  }))
  page.finish(true)
  assert.equal(pool.bytes, 4, 'pixel insertion evicts masks to meet a shared per-edition limit')
  now += 1001
  await read(1)
  assert.equal(pool.bytes, 98)
  room = 0
  await read(1); await read(1)
  assert.equal(scans, 19)
  assert.equal(pool.bytes, 0)
})

const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
test('cold-index pagination reuses only exact verified windows, not failed reads or another open',
  { skip: missing && 'requires FFmpeg and ffprobe' }, async t => {
    const h = await harness()
    t.after(h.stop)
    const file = join(root, 'region.mp4'), n = 58, pixels = 128 * 64, raw = Buffer.alloc(pixels * 3 * n, 128)
    for (let i = 0; i < n; i++) {
      const pos = 3 * i * pixels + 10 * 128 + 42
      raw[pos] += i % 2
      if (i === 29) raw[pos + 1] += 50
    }
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-s', '128x64',
      '-r', '25', '-i', 'pipe:0', '-c:v', 'libx264', '-qp', '0', '-threads', '1', '-bf', '0', file],
    { input: raw, windowsHide: true, timeout: 20000 })
    const data = await readFile(file)
    const source = await manifest('regions', { items: [{ kind: 'video', ...await original('regions', 'v.mp4', data) }] })
    const id = await h.ready(source), other = await h.ready(source)
    const crop = [42 / 128, 10 / 64, 1 / 128, 1 / 64]
    const view = { fields: ['changes'], crop, refine: true, peaks: true }
    const request = { action: 'read', id, view }
    const once = Worker.prototype.once, push = ReadStream.prototype.push
    let workers = 0, streamed = 0, invalidate = true, corrupt = false
    t.mock.method(Worker.prototype, 'once', function (event, ...args) {
      if (event === 'message') {
        workers++
        if (invalidate) { invalidate = false; h.hooks.get('llm/models-updated')('offline') }
      }
      return once.call(this, event, ...args)
    })
    t.mock.method(ReadStream.prototype, 'push', function (chunk, ...args) {
      if (chunk?.length && String(this.path).includes('observe-v1-')) {
        streamed += chunk.length
        if (corrupt) { corrupt = false; chunk[0] ^= 1 }
      }
      return push.call(this, chunk, ...args)
    })
    const read = async (v, mediaId = id) => {
      const before = streamed, approvals = h.approvals.length
      const result = await h.page(mediaId, v)
      assert.equal(streamed - before, data.length)
      assert.equal(h.approvals.length - approvals, 1)
      return result
    }
    assert.equal((await h.call(request)).code, 'RECEIVER_CHANGED')
    assert.equal(workers, 1)
    const first = await read(view)
    assert.equal(workers, 2, 'failed delivery leaves a cold miss')
    const all = first.changes.entries.slice()
    let cursor = first.cursor
    while (cursor) {
      const next = await read({ cursor })
      assert.equal(next.changes.peaks, undefined)
      all.push(...next.changes.entries)
      cursor = next.cursor
    }
    assert.deepEqual(all.map(e => e.index), Array.from({ length: n - 1 }, (_, i) => i + 1))
    assert.deepEqual((await read(view)).changes, first.changes)
    assert.equal(workers, 2, 'subsequent pages still hash but do not start another worker')
    const noPeaks = { ...view, peaks: false }
    assert.deepEqual((await read(noPeaks)).changes.entries, first.changes.entries)
    assert.equal((await read(noPeaks)).changes.peaks, undefined)
    assert.equal(workers, 3)
    const adjacent = await read({ ...view, crop: [43 / 128, ...crop.slice(1)] })
    assert.deepEqual(adjacent.changes.entries.map(e => e.index), [29, 30])
    assert.equal((await read({ ...view, span: [0, 0.16] })).changes.comparedPairs, 3)
    assert.equal(workers, 5)
    assert.equal((await h.call(request, participant())).code, 'NOT_FOUND')
    const allow = h.services.approval.request
    h.services.approval.request = () => 'rejected'
    assert.equal((await h.call(request)).code, 'APPROVAL_REJECTED')
    h.services.approval.request = allow
    assert.notEqual((await read(view, other)).changes.entries[0].areaRef, all[0].areaRef)
    assert.equal(workers, 6)
    assert.ok((await h.call({ action: 'release', id: other })).ok)
    assert.equal((await h.call({ ...request, id: other })).code, 'NOT_FOUND')
    assert.deepEqual((await read(view)).changes, first.changes)
    corrupt = true // same path, size and timestamps: only the full SHA-256 detects this
    assert.equal((await h.call(request)).code, 'INTEGRITY_FAILED')
    assert.equal(corrupt, false)
    assert.equal((await h.call(request)).code, 'NOT_FOUND')
    assert.equal(workers, 6)
  })

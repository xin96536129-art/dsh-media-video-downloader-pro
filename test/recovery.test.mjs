import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

test('offline: commit, restart, missing, stale selection, concurrent retry, collision, relink and forget', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-recovery-'))
  process.env.DSH_HOME = join(dir, 'home')
  process.env.VLENS_WORK_DIR = join(dir, 'work')
  const root = join(dir, 'files'), original = globalThis.fetch
  t.after(async () => { globalThis.fetch = original; await rm(dir, { recursive: true, force: true }) })
  const { createRecovery } = await import('../lib/recovery.mjs')
  const { createDownloader } = await import('../lib/downloads.mjs')
  const { getJob } = await import('../lib/jobs.mjs')
  const { listDownloads } = await import('../lib/panel-info.mjs')
  const signal = new AbortController().signal
  const url = 'https://www.douyin.com/video/7123456789012345678'
  let probes = 0, code = 200, payload = 'test', height = 1080, gets = 0
  const info = () => ({ source: 'douyin', awemeId: url.split('/').pop(), title: 'clip',
    videos: [{ id:'dy:high:1080', width:1920, height, size:4, url:'https://cdn.invalid/' + probes }] })
  globalThis.fetch = async src => {
    gets++
    assert.equal(String(src), 'https://cdn.invalid/' + probes)
    return new Response(payload, { status:code, headers:{ 'content-length':'4' } })
  }
  function start() {
    const manager = createRecovery()
    const loadConfig = async () => ({ downloadDir:root })
    const download = createDownloader({ loadConfig, receipts:manager.receipts })
    const deps = { loadConfig, download, revision:() => signal, universalProbe: async src => {
      assert.equal(src, url); probes++; return { ok:true, info:info() }
    } }
    const call = body => manager.run({ signal, requireOwner() {}, body }, deps)
    const list = async () => (await manager.list({ root, items:await listDownloads(undefined,root) })).items
    return { call, list, download }
  }
  async function completed(job) {
    const live = getJob(job.id)
    const deadline = Date.now() + 20000
    while (live.status === 'running' && Date.now() < deadline) await delay(20)
    assert.notEqual(live.status, 'running')
    return live
  }
  const first = start()
  const saved = await completed(await first.download({ url, info:info(), signal, args:{ variantId:'dy:high:1080' } }))
  assert.equal(saved.status,'done', saved.error)
  const [before] = await first.list()
  assert.ok(before.recordId, saved.items[0].note)
  await unlink(before.path)
  const { list, call } = start()
  const id = before.recordId, fetch = { action:'fetch', id, url:'https://ignored.invalid/' }
  assert.equal((await list())[0].missing,true)
  assert.equal(probes,0)
  height = 720
  assert.equal((await call(fetch)).ok,false)
  assert.equal(gets,1)
  height = 1080; code = 403
  const failed = await completed((await call(fetch)).job)
  assert.equal(failed.status, 'error')
  assert.equal((await list())[0].recordId,id)
  await writeFile(before.path, 'other')
  code = 200; payload = 'next'
  const [a,b] = await Promise.all([call(fetch),call(fetch)])
  assert.equal(b.ok,false)
  assert.equal((await completed(a.job)).status,'done')
  const updated = (await list()).find(row => row.recordId === id)
  assert.equal(updated.missing,false)
  assert.match(updated.warning,/摘要/)
  assert.equal(await readFile(before.path,'utf8'),'other')
  assert.equal((await call(fetch)).ok,false)
  const path = join(root,'moved.mp4')
  await rename(updated.path,path)
  assert.equal((await call({ action:'relink',id,path:before.path })).ok,false)
  assert.equal((await call({ action:'relink',id,path })).ok,true)
  assert.equal((await list()).find(row => row.recordId === id).path,path)
  const rowId = (await list()).find(row => row.recordId === id).rowId
  assert.equal((await call({ action:'remove',target:'source',rowId })).ok,false)
  assert.equal((await call({ action:'remove',target:'source',rowId,confirm:true })).ok,true)
  assert.equal((await call({ action:'remove',target:'file',rowId,confirm:true })).ok,false)
  assert.equal(await readFile(path,'utf8'),'next')
  assert.ok((await list()).every(row => !row.recordId))
  assert.equal(probes,3)
})

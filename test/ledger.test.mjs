import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const base = await mkdtemp(join(tmpdir(), 'lens-ledger-'))
process.env.DSH_HOME = join(base, 'home')
process.env.VLENS_WORK_DIR = join(base, 'work')
after(() => rm(base, { recursive: true, force: true }))
const { createLedger } = await import('../lib/ledger.mjs')
const origin = { url: 'https://example.org/watch/123', key: '123', platform: 'test', spec: {} }
const validator = item => item?.url === origin.url
const sha = data => createHash('sha256').update(data).digest('hex')
const guard = () => { throw new Error('授权已变化') }
async function fixture() {
  const root = await mkdtemp(join(base, 'media-')), dir = `${root}-records`
  const file = join(root, 'test.mp4')
  await writeFile(file, 'abc')
  const input = { root, file, origin, title: 'test' }
  const db = createLedger(dir, validator)
  return { root, dir, file, input, db }
}

test('records survive reload, owner revocation and directory changes; forgetting never removes media', async () => {
  const { root, dir, file, input, db } = await fixture()
  const { id } = await db.save(input)
  const fresh = createLedger(dir, validator)
  assert.equal((await fresh.get(id)).sha256, sha('abc'))
  assert.equal(await fresh.missing(id), false)
  assert.equal(await fresh.missing(id, base), false) // still contained in the parent
  assert.equal(await fresh.missing(id, dir), true)
  const row = { name: 'test.mp4', path: file, rel: 'test.mp4', size: 3, mtime: (await stat(file,{bigint:true})).mtime.toISOString() }
  const page = await fresh.list({ root, items:[row] })
  const { rowId, ...display } = page.items[0]
  assert.deepEqual(display, { ...row, recordId:id, sourceUrl:origin.url, missing:false })
  assert.equal((await fresh.list({ root: dir, items: [] })).items[0].missing, true)
  await assert.rejects(fresh.remove(rowId,root,'source',guard), /授权/)
  await fresh.remove(rowId,root,'source',()=>{})
  assert.equal(await readFile(file, 'utf8'), 'abc')
  assert.equal((await db.get(id)).origin, null)
  assert.equal((await db.list({root,items:[row],sources:true})).items.length,0)
  assert.equal((await db.list({root,items:[row]})).items[0].downloadOnly,true)
})

test('same-name replacement remains unclaimed; moved copy requires equal bytes and current authority', async () => {
  const { root, file, input, db } = await fixture()
  const { id } = await db.save(input)
  const copy = join(root, 'copy.mp4')
  await rename(file, copy)
  await writeFile(file, 'def')
  const items = [{ path: file, mtime: new Date().toISOString() }]
  const merged = await db.list({ root, items })
  assert.equal(merged.items.length, 2)
  assert.equal(merged.items.find(i => i.recordId === id).missing, true)
  assert.equal(merged.items.filter(i => !i.recordId).length, 1)
  await assert.rejects(db.relink(id, file, root), /摘要/)
  await assert.rejects(db.relink(id, copy, root, guard), /授权/)
  assert.equal((await db.get(id)).path, file)
  assert.equal((await db.relink(id, 'copy.mp4', root)).path, copy)
  assert.equal(await db.missing(id), false)
  const updated = await db.save({ ...input, id })
  assert.equal(updated.id, id)
  assert.match(updated.warning, /摘要/)
  assert.equal((await db.get(id)).sha256, sha('def'))
})

test('rejects directory escapes, junctions, hard links, forged IDs and invalid sources', async () => {
  const { root, file, input, db } = await fixture()
  const { id } = await db.save(input)
  const outside = await fixture()
  await symlink(outside.root, join(root, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir')
  await link(outside.file, join(root, 'hard.mp4'))
  for (const p of ['../escape', outside.file, 'test.mp4:stream', 'redirect/test.mp4', 'hard.mp4', root]) {
    await assert.rejects(db.relink(id, p, root), /目录|链接|普通文件/)
  }
  await assert.rejects(db.get('../test'), /编号/)
  await assert.rejects(db.save({ ...input, origin: {} }), /来源/)
  await assert.rejects(db.save({ ...input, sha256: sha('def') }), /摘要/)
  await assert.rejects(db.save({ ...input, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal((await db.get(id)).path, file)
})

test('parallel instances retain all receipts and deterministic pagination', async () => {
  const { root, dir, input, db } = await fixture()
  const saved = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const file = join(root, `${i}.mp4`)
    await writeFile(file, 'abc')
    return createLedger(dir, validator).save({ ...input, file })
  }))
  const ids = []
  for (const offset of [0, 5, 10]) {
    const page = await db.list({ root, items: [], limit: 5, offset })
    assert.equal(page.more, offset < 10)
    ids.push(...page.items.map(i => i.recordId))
  }
  assert.deepEqual(ids.sort(), saved.map(i => i.id).sort())
  const records = join(dir, 'records-v1')
  assert.equal((await readdir(records)).length, saved.length)
  if (process.platform !== 'win32') {
    assert.equal((await stat(records)).mode & 0o077, 0)
    assert.equal((await stat(join(records, `${ids[0]}.json`))).mode & 0o077, 0)
  }
})

test('isolated deletion: legacy file, stale selection, restart, new file and source-only view', async () => {
  const {root,dir,file,input,db} = await fixture()
  const items = [{path:file,name:'test.mp4'}]
  const list = async (sources=false) => (await db.list({root,items,sources})).items
  const first = (await list())[0]
  const ok = () => {}
  let calls = 0
  const recycle = async ({path,guard}) => { guard(); calls++; await rename(path,join(root,'mock-bin')); return {recycled:true} }
  await writeFile(file,'replacement')
  await assert.rejects(db.remove(first.rowId,root,'file',ok,recycle))
  assert.equal(calls,0)
  const current = (await list())[0]
  await assert.rejects(db.remove(current.rowId,root,'file',ok,async () => { throw new Error('unavailable') }), /unavailable/)
  assert.equal((await list()).length,1)
  assert.equal((await list())[0].downloadOnly,undefined)
  await db.remove(current.rowId,root,'file',ok,recycle)
  assert.equal(calls,1)
  const [missing] = (await db.list({root,items:[]})).items
  assert.ok(missing.downloadOnly && missing.missing)
  await db.remove(missing.rowId,root,'download',ok)
  await writeFile(file,'second')
  await db.remove((await list())[0].rowId,root,'download',ok)
  assert.deepEqual((await createLedger(dir,validator).list({root,items})).items,[])
  assert.equal(await readFile(file,'utf8'),'second')
  await writeFile(file,'third')
  assert.equal((await list()).length,1)
  const {id} = await db.save(input)
  await db.remove((await list())[0].rowId,root,'download',ok)
  assert.deepEqual(await list(),[])
  const [source] = await list(true)
  assert.equal(source.recordId,id)
  await db.remove(source.rowId,root,'source',ok)
  assert.deepEqual(await list(true),[])
  assert.deepEqual(await list(),[])
  assert.equal(await readFile(file,'utf8'),'third')
})

test('an old scan cannot target a same-name replacement or a subsequently claimed file', async () => {
  const {listDownloads} = await import('../lib/panel-info.mjs')
  const {root,dir,file,input,db} = await fixture()
  const scan = await listDownloads(undefined,root)
  await rename(file,join(root,'old.bin'))
  await writeFile(file,'xyz')
  const row = async items => (await db.list({root,items,local:true})).items[0]
  const remove = async (item, fn) => db.remove(item.rowId,root,'file',()=>{},fn)
  let calls=0
  const bad = async () => { calls++; return {recycled:false} }
  await assert.rejects(remove(await row(scan), bad),/刷新/)
  assert.equal(calls,0)
  const fresh = await row(await listDownloads(undefined,root))
  await assert.rejects(remove(fresh,bad),/未确认/)
  assert.equal(calls,1)
  await createLedger(dir,validator).save(input)
  await assert.rejects(remove(fresh,bad),/刷新/)
  assert.equal(calls,1)
  assert.equal(await readFile(file,'utf8'),'xyz')
})

test('first scan archives all pages, including unknown origins, once; dismissal survives reload', async () => {
  const { listDownloads } = await import('../lib/panel-info.mjs')
  const { root, dir, file, db } = await fixture()
  const other = join(root,'old [7123456789012345678] [4K].mp4')
  await writeFile(other,'other')
  const scan = async () => ({ root, items:await listDownloads(undefined, root) })
  const args = await scan()
  let calls = 0
  await assert.rejects(db.list({...args,guard:() => { if (++calls >= 3) guard() }}), /授权/)
  assert.deepEqual(await readdir(join(dir,'records-v1')),[])
  const reload = () => createLedger(dir,validator)
  await Promise.all([db.list({...args,limit:1}),reload().list({...args,sources:true}),db.archive({root,file})])
  const rows = (await db.list(args)).items
  assert.equal(rows.length,2)
  assert.ok(rows.every(x=>x.downloadOnly && x.downloadId && !x.recordId && !x.missing))
  assert.equal((await readdir(join(dir,'records-v1'))).length,2)
  await db.remove(rows.find(x=>x.path===other).rowId,root,'download',()=>{})
  await rename(file,join(root,'gone.bin'))
  const fresh = reload(), after = (await fresh.list(await scan())).items
  assert.equal(after.length,1)
  assert.equal(after[0].downloadId,rows.find(x=>x.path===file).downloadId)
  assert.ok(after[0].missing)
  await fresh.remove(after[0].rowId,root,'download',()=>{})
  assert.deepEqual((await reload().list(await scan())).items,[])
  assert.equal(await readFile(other,'utf8'),'other')
})

test('scanned rows upgrade on save and coalesce on relink; hidden downloads stay hidden on re-fetch',async()=>{
  const { listDownloads } = await import('../lib/panel-info.mjs')
  const {root,db,file,input} = await fixture()
  const list = async (sources=false) => (await db.list({root,items:await listDownloads(undefined,root),sources})).items
  const first = (await list())[0]
  const {id} = await db.save(input)
  assert.equal(id,first.downloadId)
  assert.equal((await list()).length,1)
  const copy = join(root,'new.mp4')
  await rename(file,copy)
  assert.equal((await list()).length,2)
  await db.relink(id,copy,root)
  const rows = await list()
  assert.equal(rows.length,1)
  await db.remove(rows[0].rowId,root,'download',()=>{})
  await rename(copy,join(root,'gone.bin'))
  await writeFile(file,'new')
  await list()
  await db.save({...input,id})
  assert.deepEqual(await list(),[])
  assert.equal((await list(true))[0].recordId,id)
})

test('a directory switch during history scan cannot index the old folder; private and staged files stay out',async()=>{
  const { listDownloads } = await import('../lib/panel-info.mjs')
  const { operationRoutes } = await import('../lib/http/operations.mjs')
  const { root, db } = await fixture()
  for (const dir of ['.bili-temp','.vlens-yt-temp','.sheets-tmp']) {
    await mkdir(join(root,dir))
    await writeFile(join(root,dir,'preview.mp4'),'old')
  }
  await writeFile(join(root,'temp.part.jpg'),'temp')
  assert.equal((await listDownloads(undefined,root)).length,1)
  const controller = new AbortController()
  const routes = operationRoutes({ recovery:db, revision:()=>controller.signal,
    loadConfig:async()=>({downloadDir:root}),listDownloads:async()=>{
      const items = await listDownloads(undefined,root)
      controller.abort()
      return items
    } })
  await assert.rejects(routes['/history'].get({query:new URLSearchParams(),requireOwner(){},signal:new AbortController().signal}),{name:'AbortError'})
  assert.deepEqual((await db.list({root,items:[]})).items,[])
  await mkdir(process.env.VLENS_WORK_DIR,{recursive:true})
  await writeFile(join(process.env.VLENS_WORK_DIR,'private.mp4'),'private')
  assert.equal((await listDownloads(undefined,process.env.VLENS_WORK_DIR)).length,0)
  const alias = join(root,'work-alias')
  await symlink(process.env.VLENS_WORK_DIR,alias,'junction')
  assert.equal((await listDownloads(undefined,alias)).length,0)
  if(process.platform==='win32') assert.equal((await listDownloads(undefined,process.env.VLENS_WORK_DIR.toUpperCase())).length,0)
})

test('local files and records remain independent for every deletion choice and after restart',async()=>{
  const { listDownloads } = await import('../lib/panel-info.mjs')
  for (const target of ['file','records','both']) {
    const {root,dir,file,input,db} = await fixture()
    const {id} = await db.save(input)
    const list = async (ledger,local=false,sources=false) => (await ledger.list({root,items:await listDownloads(undefined,root),local,sources})).items
    const [local] = await list(db,true), [record] = await list(db)
    assert.equal(local.recordId,record.recordId)
    const recycle = async ({path,guard}) => { guard();assert.equal(path,file);await rename(path,join(root,'bin'));return {recycled:true} }
    if (target === 'both') {
      await assert.rejects(db.remove(record.rowId,root,target,()=>{},async()=>({recycled:false})),/未确认/)
      assert.equal((await db.get(id)).origin.url,origin.url)
    }
    await db.remove(target==='both'?record.rowId:local.rowId,root,target,()=>{},recycle)
    await assert.rejects(db.remove(record.rowId,root,'both',()=>{},recycle),/刷新/)
    const fresh = createLedger(dir,validator)
    const files = await list(fresh,true), records = await list(fresh), sources = await list(fresh,false,true)
    assert.equal(files.length,Number(target==='records'))
    assert.equal(records.length,Number(target==='file'))
    assert.equal(sources.length,records.length)
    if(target==='file') {
      assert.equal(records[0].missing,true)
      assert.equal(records[0].sourceUrl,origin.url)
      await assert.rejects(fresh.remove(records[0].rowId,root,'both',()=>{},recycle),/刷新/)
      await fresh.remove(records[0].rowId,root,'records',()=>{})
    }
    if(target==='records') {
      assert.equal(files[0].unrecorded,true)
      assert.equal(await readFile(file,'utf8'),'abc')
      await fresh.remove(files[0].rowId,root,'file',()=>{},recycle)
    }
    assert.deepEqual(await list(fresh,true),[])
    assert.deepEqual(await list(fresh),[])
    await assert.rejects(fresh.get(id),/移除/)
  }
})

test('combined removal keeps history when owner changes after recycling',async()=>{
  const {root,input,db} = await fixture()
  await db.save(input)
  const [row] = (await db.list({root,items:[]})).items
  let allowed = true
  await assert.rejects(db.remove(row.rowId,root,'both',()=>{if(!allowed) guard()},async({path})=>{
    await rename(path,join(root,'bin'));allowed=false;return {recycled:true}
  }),/已回收.*记录未能删除/)
  const [missing] = (await db.list({root,items:[]})).items
  assert.ok(missing.missing && missing.sourceUrl===origin.url)
})

test('overlapping folders and Windows case changes never duplicate or resurrect an indexed file',async()=>{
  const {listDownloads} = await import('../lib/panel-info.mjs')
  const {root,db,file} = await fixture()
  const child = join(root,'Videos')
  await mkdir(child)
  await rename(file,join(child,'demo.mp4'))
  const alias = process.platform === 'win32' ? join(root,'videos') : child
  const scan = async folder => (await db.list({root:folder,items:await listDownloads(undefined,folder)})).items
  const [row] = await scan(child)
  assert.equal((await scan(alias)).length,1)
  const rows = await scan(root)
  assert.equal(rows.length,1)
  assert.equal(rows[0].downloadId,row.downloadId)
  assert.equal(rows[0].missing,false)
  await db.remove(rows[0].rowId,root,'records',()=>{})
  assert.deepEqual(await scan(alias),[])
  assert.deepEqual(await scan(child),[])
  await writeFile(join(child,'demo.mp4'),'replacement')
  assert.equal((await scan(root)).length,1)
})

test('legacy retained source is recoverable without undoing dismissal',async()=>{
  const {root,db,file,input} = await fixture()
  const {id} = await db.save(input)
  const opts = {root,items:[]}
  const [row] = (await db.list(opts)).items
  await db.remove(row.rowId,root,'download',()=>{})
  await rename(file,join(root,'gone.bin'))
  const page = await db.list(opts)
  assert.ok(page.hasRetained && !page.items.length)
  const [source] = (await db.list({...opts,retained:true})).items
  assert.ok(source.missing && source.hidden && source.recordId===id)
  await db.remove(source.rowId,root,'records',()=>{})
  assert.equal((await db.list(opts)).hasRetained,undefined)
})

test('parallel indexing drains staged writes before rejection; next scan and pagination see exactly one row per file',async()=>{
  const {listDownloads}=await import('../lib/panel-info.mjs')
  const {root,db,dir}=await fixture()
  for(let i=0;i<24;i++) await writeFile(join(root,`file-${i}.mp4`),'abc')
  const items=await listDownloads(undefined,root)
  let calls=0
  await assert.rejects(db.list({root,items,guard:()=>{ if(++calls>=10)guard() }}),/授权/)
  assert.deepEqual(await readdir(join(dir,'records-v1')),[])
  const a=await db.list({root,items,limit:9})
  const b=await db.list({root,items,offset:9})
  assert.ok(a.more&&!b.more)
  assert.equal(new Set([...a.items,...b.items].map(x=>x.downloadId)).size,25)
  assert.equal((await readdir(join(dir,'records-v1'))).length,25)
})

test('a fresh list cannot reuse a previously verified parent or a changed receipt',async()=>{
  const {listDownloads}=await import('../lib/panel-info.mjs')
  const {root,db,dir,file}=await fixture()
  const group=join(root,'group'), elsewhere=join(root,'elsewhere')
  await mkdir(group); await rename(file,join(group,'one.mp4'))
  const items=await listDownloads(undefined,root)
  const [first]=(await db.list({root,items})).items
  await rename(group,elsewhere)
  await symlink(elsewhere,group,process.platform==='win32'?'junction':'dir')
  assert.equal((await db.list({root,items:[]})).items[0].missing,true)
  const path=join(dir,'records-v1',`${first.downloadId}.json`)
  const external=JSON.parse(await readFile(path))
  await writeFile(path,JSON.stringify({...external,size:external.size+1}))
  await assert.rejects(db.remove(first.rowId,root,'records',()=>{}),/刷新/)
  await writeFile(path,'{')
  const bad=await db.list({root,items:[]})
  assert.ok(bad.warning&&!bad.items.length)
})

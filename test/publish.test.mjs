import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, test } from 'node:test'
import { jpeg } from './artwork.mjs'

const root = await fs.mkdtemp(join(tmpdir(), 'vlens-publish-'))
const home = join(root, 'home')
Object.assign(process.env, {
  DSH_HOME: home, DSH_PROFILE:'unit', DSH_PROFILE_DIR:join(home,'profiles','unit'),
  VLENS_WORK_DIR:join(root,'work'), VLENS_NO_AUTOPRUNE:'1',
  TEMP:root, TMP:root, TMPDIR:root, HOME:root, USERPROFILE:root,
})
after(() => fs.rm(root, {recursive:true, force:true, maxRetries:3}))
const { publishFile } = await import('../lib/engines/publish.mjs')
const { legacyUrl } = await import('../lib/origin.mjs')
const bili = await import('../lib/engines/bili.mjs')
const { startXhsDownload } = await import('../lib/engines/xhs.mjs')
const { createDownloadPlan, bindFfmpeg } = await import('../lib/download-plan.mjs')
const fixture = () => fs.mkdtemp(join(root, 'case-'))
const failure = code => Object.assign(new Error(code), { code })
const noLinks = t => t.mock.method(fs, 'link', async () => { throw failure('ENOTSUP') })

for (const fallback of [false,true]) {
  test(`并发同名成品保留旧文件、档位和分 P 提示，冲突后按实际路径交付（禁用硬链=${fallback}）`, async t => {
    const dir = await fixture()
    if (fallback) noLinks(t)
    const file = join(dir, '标题[BV0123456789_P2] [1080P].mp4')
    await fs.writeFile(file, 'old')
    const items = await Promise.all(Array.from({ length:24 }, async (_, i) => {
      const temp = join(dir, `${i}.part`)
      await fs.writeFile(temp, String(i))
      return publishFile(temp, file, t.signal)
    }))
    assert.equal(new Set(items).size, items.length)
    assert.equal(await fs.readFile(file,'utf8'), 'old')
    assert.equal((await fs.readdir(dir)).length, items.length + 1)
    for (const [i, path] of items.entries()) {
      assert.equal(await fs.readFile(path,'utf8'), String(i))
      assert.equal((await fs.stat(path)).nlink, 1)
      assert.match(basename(path), /^标题\[BV0123456789_P2\] \[1080P\] \([a-f0-9]+\)\.mp4$/)
      assert.equal(legacyUrl(path), 'https://www.bilibili.com/video/BV0123456789?p=2')
    }
  })
}

test('提交之前取消不写目标；提交后遇到临时占用，仍只对一个成品报成功', async t => {
  const dir = await fixture(), temp = join(dir,'input.part'), file = join(dir,'movie.mp4')
  await fs.writeFile(temp,'ready')
  await assert.rejects(publishFile(temp,file,AbortSignal.abort()), { name:'AbortError' })
  assert.deepEqual(await fs.readdir(dir), ['input.part'])
  const unlink = fs.unlink, stop = new AbortController()
  let blocked = false
  t.mock.method(fs,'unlink', async path => {
    if (!blocked) { stop.abort(); blocked = true; throw failure('EBUSY') }
    return unlink(path)
  })
  assert.equal(await publishFile(temp,file,stop.signal),file)
  assert.deepEqual(await fs.readdir(dir), ['movie.mp4'])
  assert.equal(await fs.readFile(file,'utf8'),'ready')
})

test('无硬链保底：并发打开导致暂时无法移动时重新确认占位，重试只提交一次', async t => {
  const dir = await fixture(), temp = join(dir,'input.part'), file = join(dir,'video.mp4')
  await fs.writeFile(temp,'ready')
  noLinks(t)
  t.mock.method(fs,'rename',async () => { throw failure('EPERM') },{times:1})
  assert.equal(await publishFile(temp,file,t.signal),file)
  assert.deepEqual(await fs.readdir(dir), ['video.mp4'])
  assert.equal(await fs.readFile(file,'utf8'),'ready')
})

for (const fault of ['cancel','disk','busy-cleanup','changed','changed-before-retry']) {
  test(`无硬链保底：${fault} 不替换别人的文件、不留下自己的空占位`, async t => {
    const dir = await fixture(), temp = join(dir,'input.part'), file = join(dir,'video.mp4')
    await fs.writeFile(temp,'ready')
    noLinks(t)
    const stop = new AbortController(), stat = fs.lstat
    if (fault === 'changed-before-retry') t.mock.method(fs,'rename',async () => {
      await fs.writeFile(file,'changed')
      throw failure('EPERM')
    },{times:1})
    else if (fault === 'disk' || fault === 'busy-cleanup') t.mock.method(fs,'rename',async () => { throw failure('EIO') })
    else t.mock.method(fs,'lstat',async (path, opts) => {
      if (fault === 'cancel') stop.abort()
      else await fs.writeFile(path,'changed')
      return stat(path, opts)
    })
    if (fault === 'busy-cleanup') t.mock.method(fs,'unlink',async () => { throw failure('EBUSY') },{times:1})
    await assert.rejects(publishFile(temp,file,stop.signal), fault === 'cancel' ? { name:'AbortError' }
      : fault.startsWith('changed') ? /目标位置已变化/ : { code:'EIO' })
    assert.equal(await fs.readFile(temp,'utf8'),'ready')
    if (fault.startsWith('changed')) assert.equal(await fs.readFile(file,'utf8'),'changed')
    else assert.deepEqual(await fs.readdir(dir), ['input.part'])
  })
}

const id = 'BV0123456789'
function media(source, which, audio = false) {
  const url = 'https://fixture.invalid/' + which
  return { title:'同名', source, bvid:id, noteId:id, videos:[{id:'v', url}],
    audios:audio ? [{id:'a',url:url+'-audio'}] : [], covers:[{id:'c',url:url+'-cover'}] }
}
async function save(dir, info, args) {
  const plan = bindFfmpeg(createDownloadPlan(info,args),'')
  const start = info.source === 'bilibili' ? bili.startDownload : startXhsDownload
  const end = Promise.withResolvers()
  await start({ plan, outDir:dir }, {onUpdate(job) { if (job.status !== 'running') end.resolve(job) }})
  const job = await end.promise
  assert.equal(job.status,'done',job.error)
  assert.equal(job.partial,false)
  return job.items.map(item=>item.file)
}

test('两种原生引擎同时发布同名视频和封面，成品与各自的任务一一对应', {timeout:10000}, async t => {
  const dir = await fixture()
  t.mock.method(globalThis,'fetch',async url => new Response(url.endsWith('-cover') ? jpeg : new URL(url).pathname))
  const files = await Promise.all(['bilibili','xhs'].map(source=>save(dir,media(source,source),{cover:true})))
  assert.equal(new Set(files.flat()).size,4)
  assert.equal((await fs.readdir(dir)).length,4)
  assert.equal(await fs.readFile(files[0][0],'utf8'),'/bilibili')
  assert.equal(await fs.readFile(files[1][0],'utf8'),'/xhs')
  for (const [,cover] of files) assert.deepEqual(await fs.readFile(cover),jpeg)
})

test('B 站分轨与纯音轨分别保留实际路径，清理私有中间目录', {timeout:10000}, async t => {
  const dir = await fixture()
  t.mock.method(globalThis,'fetch',async url=>new Response(new URL(url).pathname))
  const sets = []
  for (const k of ['earlier','later']) {
    const info = media('bilibili',k,true)
    const [video,audio] = await save(dir,info,{})
    const [single] = await save(dir,info,{pick:{audio:true,audioId:'a'}})
    sets.push(video,audio,single)
    assert.match(video,/\.video\.mp4$/)
    assert.match(audio,/\.audio\.m4a$/)
    assert.equal(await fs.readFile(video,'utf8'),'/'+k)
    for (const path of [audio,single]) assert.equal(await fs.readFile(path,'utf8'),'/'+k+'-audio')
  }
  assert.equal(new Set(sets).size,6)
  assert.equal((await fs.readdir(dir)).length,6)
})

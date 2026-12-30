import { harness, root, cleanup } from './observe-harness.mjs'
import { jpeg } from './artwork.mjs'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { Socket } from 'node:net'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

after(cleanup)
const { getJob } = await import('../lib/jobs.mjs')
const { bindFfmpeg, createDownloadPlan } = await import('../lib/download-plan.mjs')
const { decorate } = await import('../lib/engines/acquire.mjs')
const { probeCache } = await import('../lib/protocol.mjs')
const dir = join(root, 'Downloads', 'video-lens')
const bvid = 'BV' + '3'.repeat(10), url = `https://www.bilibili.com/video/${bvid}`
const cdn = name => `https://fixture.bilivideo.com/${name}?sig=fixture-private`
const body = (n, length = true) => new Response(Buffer.alloc(n, n), { headers: length ? { 'Content-Length': n } : {} })

// Use the registered tool, real selection, transfer, seal and status paths.
// No binaries (including remote ffprobe); Bilibili must commit the two tracks separately.
async function offline(t, fetch) {
  t.mock.method(Socket.prototype, 'connect', () => { throw Error('offline') })
  t.mock.method(ChildProcess.prototype, 'spawn', () => { throw Error('offline') })
  t.mock.method(globalThis, 'fetch', (raw, opts) => fetch(new URL(raw), new Headers(opts.headers)))
  const h = await harness()
  t.after(h.stop)
  await mkdir(dir, { recursive: true })
  return h
}

async function settle(id) {
  const job = getJob(id), deadline = Date.now() + 5000
  assert.equal(job.dir, dir)
  while (job.status === 'running' && Date.now() < deadline) await wait(5)
  assert.notEqual(job.status, 'running')
  assert.ok(!(await readdir(dir)).some(name => name.endsWith('.part') || name.startsWith('.bili-')))
  return job
}

async function save(h, args = {}) {
  const start = await h.lens({ action:'download', url, ...args })
  assert.equal(start.status, 'running', start.message)
  await settle(start.jobId)
  const result = await h.lens({ action:'status', jobId:start.jobId })
  assert.ok(result.ok && result.status !== 'running')
  assert.doesNotMatch(JSON.stringify(result), /https?:|fixture-private/)
  return result
}

async function failed(h, result, expected) {
  assert.deepEqual([result.status, result.partial, !!result.filePath, !!result.observeSource], ['error',false,false,false])
  assert.match(result.message, expected)
  assert.equal((await h.call({ action:'open', source:`download:${result.jobId}` })).code, 'NOT_FOUND')
}

async function bili(t, title, audio = []) {
  const video = { id:80, codecid:7, width:1920, height:1080, frameRate:30, bandwidth:160000, size:8, baseUrl:cdn('video') }
  const f = { video, videos:[video], calls:[], reply:() => body(8) }
  const ok = data => Response.json({ code:0, data })
  f.h = await offline(t, (u, headers) => {
    if (u.pathname.endsWith('/view')) return ok({ bvid, title, cid:1, aid:3, duration:10, pic:cdn('cover') })
    if (u.pathname.endsWith('/nav')) return ok({ isLogin:false, wbi_img:{ img_url:'a'.repeat(32), sub_url:'b'.repeat(32) } })
    if (u.pathname.endsWith('/playurl')) return ok({ dash:{ video:f.videos, audio, has_audio:!!audio.length } })
    assert.equal(headers.get('range'), null)
    f.calls.push(u.pathname)
    return f.reply(u.pathname)
  })
  return f
}

for (const [index, [name, reply]] of [
  ['short 200 with a self-consistent length', () => body(7)],
  ['short 200 despite matching headers', () => new Response(Buffer.alloc(7), { headers:{ 'Content-Length':'8' } })],
  ['short 200 without a length', () => body(7, false)],
  ['oversized 200 without a length', () => body(9, false)],
  ['self-consistent but smaller 206', () => new Response(Buffer.alloc(7), { status:206, headers:{ 'Content-Range':'bytes 0-6/7' } })],
].entries()) test(`source bytes: silent DASH rejects ${name}; only a fresh full save can be reused`, async t => {
  const title = `silent${index}`, f = await bili(t, title), file = join(dir, `${title}[${bvid}].mp4`)
  await writeFile(file, 'old')
  f.reply = reply
  const bad = await save(f.h)
  assert.deepEqual([bad.status, !!bad.observeSource, await readFile(file,'utf8') === 'old'], ['error',false,true])
  await failed(f.h, bad, /原件传输.*字节.*8.*重试/)
  f.reply = () => body(8, false)
  const good = await save(f.h)
  assert.notEqual(bad.jobId, good.jobId)
  assert.deepEqual([good.status, good.filePath, good.observeSource], ['done',join(dir, `${title}[${bvid}] (1).mp4`),`download:${good.jobId}`])
  assert.equal(await readFile(file,'utf8'), 'old')
  assert.deepEqual(await readFile(good.filePath), Buffer.alloc(8,8))
  assert.deepEqual(f.calls, ['/video','/video'])
})

test('source bytes: DASH exact URL aliases keep known lengths even under a different id', async t => {
  const f = await bili(t,'alias')
  f.videos.push({ ...f.video, id:64 })
  delete f.video.size
  const first = await save(f.h)
  assert.equal(first.status,'done')
  f.reply = () => body(7)
  const second = await save(f.h)
  assert.deepEqual([second.status,!!second.observeSource,(await readFile(first.filePath)).length],['error',false,8])
  await failed(f.h,second,/原件传输.*字节.*8.*重试/)
  f.video.size = 9
  const mismatch = await f.h.lens({action:'download',url})
  assert.ok(!mismatch.ok && !mismatch.jobId)
  assert.match(mismatch.message,/字节/)
  assert.deepEqual(f.calls,['/video','/video'])
})

test('source bytes: the exact selected DASH audio must pass before publishing either split output alongside existing files', async t => {
  const f = await bili(t, 'split', [
    { id:30280, bandwidth:192000, size:4, baseUrl:cdn('main') },
    { id:30216, bandwidth:64000, size:'5', baseUrl:cdn('selected') },
  ])
  const preview = await f.h.lens({ action:'probe', url })
  const args = { audioId:JSON.parse(preview.infoJson).assets.audios[1].id }
  const files = ['video.mp4','audio.m4a'].map(ext => join(dir, `split[${bvid}].${ext}`))
  for (const file of files) await writeFile(file, 'old')
  const before = (await readdir(dir)).sort()
  f.reply = path => path === '/video' ? body(8) : body(4, false)
  await failed(f.h, await save(f.h, args), /音轨传输.*字节.*5.*重试/)
  assert.deepEqual((await readdir(dir)).sort(), before)
  for (const file of files) assert.equal(await readFile(file,'utf8'), 'old')
  f.reply = path => path === '/video' ? body(8) : body(5)
  const good = await save(f.h, args)
  assert.equal(good.observeSource, `download:${good.jobId}`)
  assert.deepEqual(f.calls, ['/video','/selected','/video','/selected'])
  const saved = getJob(good.jobId).items.map(item => item.file)
  assert.deepEqual(saved, ['video.mp4','audio.m4a'].map(ext => join(dir, `split[${bvid}] (1).${ext}`)))
  for (const file of files) assert.equal(await readFile(file,'utf8'), 'old')
  assert.deepEqual(await Promise.all(saved.map(file => readFile(file))), [Buffer.alloc(8,8),Buffer.alloc(5,5)])
})

test('source bytes: mux, standalone M4A and MP3 use the frozen input sizes before conversion', async t => {
  const { startDownload } = await import('../lib/engines/bili.mjs')
  await offline(t, u => body(u.pathname === '/video' ? 8 : 4))
  for (const args of [{}, { pick:{ audio:true } }, { mode:'audio' }]) {
    const info = decorate({ bvid, title:'audio', videos:[{ id:'v', url:cdn('video'), size:8 }],
      audios:[{ id:'a', url:cdn('selected'), size:5 }] }, 'bilibili')
    const plan = bindFfmpeg(createDownloadPlan(info,args), 'must-not-run')
    info.assets.audios[0].size = 4
    assert.equal(plan.audio.bytes, 5)
    const part = plan.manifest.parts[0]
    assert.deepEqual([part.bytes, part.audioBytes], plan.video ? [8,5] : [5,undefined])
    assert.doesNotMatch(JSON.stringify(plan.manifest), /https?:|fixture-private/)
    const job = await settle((await startDownload({ plan, outDir:dir })).id)
    assert.equal(job.status, 'error')
    assert.match(job.error, /音轨传输.*字节.*5.*重试/)
  }
})

test('source bytes: an independently saved cover cannot turn a wrong-sized video into a reusable download', async t => {
  const f = await bili(t, 'partial')
  f.reply = path => path === '/cover' ? new Response(jpeg) : body(7)
  const result = await save(f.h, { cover:true })
  assert.deepEqual([result.status, result.partial, result.observeSource], ['done',true,undefined])
  assert.match(result.message, /原件传输.*字节.*8.*重试/)
  assert.deepEqual(await readFile(result.filePath), jpeg)
  assert.deepEqual(getJob(result.jobId).items.map(item => item.status), ['error','done'])
})

test('source bytes: XHS mobile stream checks the selected row before replacing the file', async t => {
  const noteId = 'a'.repeat(24), link = `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=fixture`
  const row = { width:1280, height:720, frameRate:30, size:8, masterUrl:'https://cdn.invalid/sample.mp4' }
  const noteData = { noteId, title:'mobile', type:'video', video:{ media:{ stream:{ h264:[row] } } } }
  const page = JSON.stringify({ noteData:{ data:{ noteData } } })
  let bytes = 8
  const h = await offline(t, u => u.hostname === 'www.xiaohongshu.com' ?
    new Response(`<script>window.__INITIAL_STATE__=${page}</script>`) : body(bytes))
  const good = await save(h, { url:link })
  assert.equal(good.status, 'done')
  bytes = 7
  await failed(h, await save(h, { url:link }), /原件传输.*字节.*8.*重试/)
  assert.deepEqual(await readFile(good.filePath), Buffer.alloc(8,8))
})

test('source bytes: XHS origin matching a listed backup refuses a short response before replacement', async t => {
  const noteId = '3'.repeat(24), link = `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=fixture`
  const origin = 'https://sns-video-bd.xhscdn.com/one'
  const row = { width:1280, height:720, frameRate:30, size:8, masterUrl:'https://sns-video-bd.xhscdn.com/main', backupUrls:[origin] }
  const noteData = { noteId, title:'backup', type:'video', video:{ consumer:{originVideoKey:'one'}, media:{ stream:{ h264:[row] } } } }
  const page = JSON.stringify({ noteData:{ data:{ noteData } } })
  let bytes = 8
  const hits = []
  const h = await offline(t, u => {
    if (u.hostname === 'www.xiaohongshu.com') return new Response(`<script>window.__INITIAL_STATE__=${page}</script>`)
    hits.push(u.href); return body(bytes)
  })
  const first = await save(h, { url:link })
  assert.equal(first.status, 'done')
  bytes = 7
  const second = await save(h, { url:link })
  assert.deepEqual(hits,[origin,origin])
  assert.deepEqual([second.status,!!second.observeSource,(await readFile(first.filePath)).length],['error',false,8])
  await failed(h,second,/原件传输.*字节.*8.*重试/)
})

test('source bytes: XHS origin inherits exact length only when it names the same listed resource', async () => {
  const { extractVideos } = await import('../lib/engines/xhs.mjs')
  const masterUrl = 'https://sns-video-bd.xhscdn.com/one'
  const row = { width:1280,height:720,size:8,masterUrl }
  const h264 = [row]
  const origin = originVideoKey => extractVideos({ video:{ consumer:{ originVideoKey },media:{ stream:{ h264 } } } })[0]
  assert.equal(origin('two').size,0)
  assert.equal(origin('one').size,8)
  h264.push({ ...row, size:7 })
  assert.throws(() => origin('one'), /字节/)
})

test('source bytes: display rates and approximate extractor sizes are not transfer contracts', async t => {
  const f = await bili(t, 'estimate')
  delete f.video.size
  const info = decorate({ videos:[f.video], duration:10 }, 'bilibili')
  const cache = probeCache(), shown = cache.put(url,info)
  assert.equal(shown.assets.videos[0].size, 200000)
  assert.equal(createDownloadPlan(cache.get(url,shown.ref)).video.bytes, undefined)
  const estimate = { source:'ytdlp', videos:[{ id:'1', size:123, height:1080 }] }
  assert.equal(createDownloadPlan(estimate).video.bytes, undefined)
  f.reply = () => body(7, false)
  const result = await save(f.h)
  assert.equal(result.status, 'done')
  assert.deepEqual(await readFile(result.filePath), Buffer.alloc(7,7))
})

const id = '7'.repeat(19), direct = `https://www.douyin.com/video/${id}`
async function douyin(t, change) {
  const media = 'https://aweme.snssdk.com/aweme/v1/play/?video_id=sample&ratio=720p'
  const item = { aweme_id:id, desc:'original', video:{ width:1920, height:1080, play_addr:{ url_list:[media], data_size:99 } } }
  change?.(item)
  const data = { loaderData:{ one:{ videoInfoRes:{ item_list:[item] } } } }
  const f = { calls:[], pin:() => body(8), reply:() => body(8) }
  f.h = await offline(t, (u, headers) => {
    if (u.hostname === 'ttwid.bytedance.com') return new Response(null)
    if (u.hostname === 'www.iesdouyin.com') return new Response(`<script>window._ROUTER_DATA=${JSON.stringify(data)}</script>`)
    f.calls.push([u.searchParams.get('ratio'), headers.get('range')])
    if (headers.has('range')) return f.pin()
    const res = f.reply(u)
    if (!res.headers.has('Content-Type')) res.headers.set('Content-Type','video/mp4')
    return res
  })
  return f
}

for (const height of [720,1080]) test(`source bytes: Douyin direct ${height}p uses the actual listed file, not an invented ratio`, async t => {
  const file = 'https://v3.douyinvod.com/main.mp4?sig=fixture-private'
  const f = await douyin(t, item => {
    item.video = { width:height * 16/9, height, play_addr:{ uri:'asset', data_size:8, url_list:[file] } }
  })
  const again = () => save(f.h, { url:direct })
  const first = await again()
  assert.equal(first.status, 'done')
  const urls = []
  f.reply = u => { urls.push(u.href); return body(7) }
  const second = await again()
  assert.deepEqual([second.status, !!second.observeSource, (await readFile(first.filePath)).length], ['error',false,8])
  await failed(f.h, second, /原件传输.*字节.*8.*重试/)
  f.reply = u => { urls.push(u.href); return body(9, false) }
  await failed(f.h, await again(), /原件传输.*字节.*8.*重试/)
  f.reply = u => { urls.push(u.href); return body(8, false) }
  assert.equal((await again()).status, 'done')
  assert.deepEqual(urls, [file,file,file])
  assert.deepEqual(f.calls, Array(4).fill([null,null]))
})

test('source bytes: Douyin original cannot reappear as an unpinned 720p alias through an hd preset', async t => {
  const f = await douyin(t, item => {
    const a = item.video.play_addr
    a.url_list[0] = a.url_list[0].replace('720p','default')
    delete a.data_size
  })
  const hd = () => f.h.lens({ action:'download', url:direct, preset:'hd' })
  const attempt = await hd()
  if (attempt.jobId) {
    await settle(attempt.jobId)
    const first = await f.h.lens({ action:'status', jobId:attempt.jobId })
    f.reply = () => body(7)
    const second = await save(f.h,{ url:direct, preset:'hd' })
    assert.deepEqual([second.status,!!second.observeSource,(await readFile(first.filePath)).length],['error',false,8])
  }
  assert.ok(!attempt.ok && !attempt.jobId)
  assert.match(attempt.message,/预设上限/)
  assert.deepEqual(f.calls,[['default','bytes=0-0']])
  const first = await save(f.h,{ url:direct })
  assert.equal(first.status,'done')
  f.reply = () => body(7)
  await failed(f.h, await save(f.h,{url:direct,preset:'fhd'}),/原件传输.*字节.*8.*重试/)
  assert.deepEqual(await readFile(first.filePath), Buffer.alloc(8,8))
})

test('source bytes: Douyin changing watermarks or ratio never inherits a different file size', async () => {
  const { douyinCandidates } = await import('../lib/engines/douyin.mjs')
  for (const [path,ratio,shared,high] of [['playwm','1080p',0,0],['play','1080p',99,99],['play','720p',99,0]]) {
    const media = `https://aweme.snssdk.com/aweme/v1/${path}/?video_id=sample&ratio=${ratio}`
    const video = { width:1920, height:1080, play_addr:{ url_list:[media], data_size:99 } }
    const opts = { pinOriginal:async () => 8 }
    const info = await douyinCandidates({ video }, id, opts)
    assert.deepEqual(info.videos.map(v => v.size), ratio === '1080p' ? [8,high] : [8,high,shared])
    assert.equal(new Set(info.videos.map(v => v.url)).size,info.videos.length)
    video.play_addr.url_list = [media.replace('/playwm/','/play/').replace(ratio,'default')]
    await assert.rejects(douyinCandidates({ video },id,opts), /字节/)
  }
})

for (const site of ['douyin','xhs']) test(`source bytes: ${site} never commits a truncated album as the whole work`, async t => {
  const dy = site === 'douyin', noteId = 'a'.repeat(24), link = dy ? direct : `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=fixture`
  const image = 'https://sns-webpic-qc.xhscdn.com/real', row = { index:1, width:16, height:16, url:image, url_list:['https://v3.douyinvod.com/real'] }
  const base = dy ? { aweme_id:id, desc:'album', images:[row] } : { noteId, title:'album', type:'normal', imageList:[row], desc:'still' }
  let item, gets = 0
  const h = await offline(t, u => {
    if (u.hostname === 'ttwid.bytedance.com') return new Response(null)
    if (u.hostname === 'www.iesdouyin.com') return new Response(`<script>window._ROUTER_DATA=${JSON.stringify({loaderData:{one:{videoInfoRes:{item_list:[item]}}}})}</script>`)
    if (u.hostname === 'www.xiaohongshu.com') return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify({noteData:{data:{noteData:item}}})}</script>`)
    gets++; return new Response(jpeg)
  })
  const incomplete = dy ? [{image_count:2},{has_more:true},{images:[row,{...row,index:3}]}] :
    [{imageCount:2},{imageNum:2},{imagesCount:2},{imageListHasMore:true},{imageHasMore:true},{hasMoreImages:true},{hasMore:true},{hasNextPage:true},{nextCursor:'more'},{imageList:[row,{...row,index:3}]}]
  for (const patch of incomplete) {
    item = { ...base, ...patch }
    const result = await h.lens({ action:'download', url:link })
    if (result.jobId) await settle(result.jobId)
    assert.deepEqual([result.ok,!!result.jobId,gets],[false,false,0])
    assert.match(result.message, /图集.*不完整/)
  }
  item = { ...base, ...(dy ? {image_count:1} : {imageCount:1}) }
  const ok = await save(h, { url:link })
  assert.equal(ok.status, 'done')
  assert.equal(gets,1)
  assert.deepEqual(await readFile(ok.filePath), jpeg)
})

test('source bytes: Douyin original honors both whole and one-byte preflights, not the share rendition size', async t => {
  const f = await douyin(t), again = () => save(f.h, { url:direct })
  const first = await again()
  assert.equal(first.status, 'done')
  f.reply = () => body(7)
  await failed(f.h, await again(), /原件传输.*字节.*8.*重试/)
  f.pin = () => new Response(Buffer.from('x'), { status:206, headers:{ 'Content-Range':'bytes 0-0/8', 'Content-Length':'1' } })
  f.reply = () => body(7, false)
  await failed(f.h, await again(), /原件传输.*字节.*8.*重试/)
  assert.deepEqual(await readFile(first.filePath), Buffer.alloc(8,8))
  f.reply = () => new Response(Buffer.alloc(8,8), { status:206, headers:{ 'Content-Range':'bytes 0-7/8' } })
  assert.equal((await again()).status, 'done')
  assert.deepEqual(f.calls, Array(4).fill([['default','bytes=0-0'],['default',null]]).flat())
})

test('source bytes: invalid or encoded original preflights never pin a wire size or silently select a lower variant', async t => {
  const f = await douyin(t)
  for (const [status, headers, reply = 'x'] of [
    [206, { 'Content-Range':'invalid/8' }], [206, { 'Content-Range':'bytes 1-1/8' }],
    [206, { 'Content-Range':'bytes 0-0/8', 'Content-Length':'2' }],
    [206, { 'Content-Range':'bytes 0-0/8' }, 'xx'],
    [206, { 'Content-Range':'bytes 0-0/8', 'Content-Encoding':'gzip' }],
    [200, {}], [200, { 'Content-Length':'8', 'Content-Type':'text/html' }],
    [200, { 'Content-Range':'bytes 0-0/8' }], [200, { 'Content-Length':'8e0' }],
    [200, { 'Content-Length':'8', 'Content-Encoding':'br' }], [200, { 'Content-Length':'9007199254740993' }],
  ]) {
    f.pin = () => new Response(Buffer.from(reply), { status, headers })
    const result = await f.h.lens({ action:'download', url:direct })
    if (result.jobId) await f.h.lens({ action:'cancel', jobId:result.jobId })
    assert.ok(!result.ok && !result.jobId)
    assert.match(result.message, /媒体预检.*字节/)
    assert.deepEqual(f.calls.splice(0), [['default','bytes=0-0']])
  }
})

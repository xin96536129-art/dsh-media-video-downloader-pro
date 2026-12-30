import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, harness, root } from './observe-harness.mjs'

after(cleanup)
const { pin, publicHost } = await import('../lib/sources/transport.mjs')
const { requestDetail, sourceBody } = await import('../lib/sources/request.mjs')
const { ingest, resolvePlan } = await import('../lib/observe/ingest.mjs')
const { planBili } = await import('../lib/sources/bili.mjs')
const signal = new AbortController().signal, secret = randomUUID(), tag = `"${randomUUID()}"`
const target = `https://cdn.example.org/original?key=${secret}`
const meta = { 'content-type':'video/mp4', 'content-length':'4', etag:tag }
const tail = { ...meta, 'content-length':'2', 'content-range':'bytes 2-3/4' }
const suffix = (bytes = 'cd') => new Response(bytes, { status:206, headers:tail })
const read = async (object, allow) => new Response(sourceBody(await object.open(signal, allow))).text()
function broken(bytes = 'ab', code = 'UND_ERR_SOCKET') {
  let prefix = Buffer.from(bytes)
  return new ReadableStream({ pull(out) {
    if (prefix.length) { out.enqueue(prefix); prefix = Buffer.alloc(0); return }
    out.error(new Error(secret, { cause:{ code } }))
  } }, { highWaterMark:0 })
}

async function pair(last, { first = broken(), head = meta, headers = meta, owner = signal, kind = 'video' } = {}) {
  const calls = []
  const object = await pin({ signal:owner, allowed:publicHost, async fetchImpl(url, init) {
    assert.equal(url, target)
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'manual')
    calls.push([init.method,init.headers.Range,init.headers['If-Match']])
    if (init.method === 'HEAD') return new Response(null, { headers:head })
    if (calls.length === 2) return new Response(first, { headers })
    return last(init)
  } }, target, kind)
  return { object, calls }
}

test('RC8: a one-byte pin and whole 206 can recover one exact unreceived suffix, never a new source', async () => {
  const calls = []
  const object = await pin({ signal, allowed:publicHost, async fetchImpl(url, { method, headers }) {
    assert.equal(url, target)
    assert.equal(headers['Accept-Encoding'], 'identity')
    calls.push([method,headers.Range,headers['If-Match']])
    if (method === 'HEAD') return new Response(null, { status:405 })
    if (headers.Range === 'bytes=0-0') return new Response('a', { status:206, headers:{ ...meta, 'content-range':'bytes 0-0/4', 'content-length':'1' } })
    if (headers.Range) return suffix()
    return new Response(broken('ab','ECONNRESET'), { status:206, headers:{ ...meta, 'content-range':'bytes 0-3/4' } })
  } }, target, 'video')
  assert.equal(object.canResume,true)
  const claims = []
  assert.equal(await read(object, n => !!claims.push(n)), 'abcd')
  assert.deepEqual(claims,[2])
  assert.deepEqual(calls, [['HEAD',undefined,undefined], ['GET','bytes=0-0',undefined], ['GET',undefined,tag], ['GET','bytes=2-3',tag]])
  assert.ok(!JSON.stringify(object).includes(secret))
})

test('RC8: no retry on clean short EOF, empty/full disconnect, TLS, unclassified, cancellation, image, opt-out or missing approval', async () => {
  const image = { ...meta, 'content-type':'image/png' }
  for (const options of [{ first:'ab' }, { first:broken('') }, { first:broken('abcd') },
    { first:broken('ab','CERT_HAS_EXPIRED') }, { first:broken('ab','UNKNOWN') }, { allow:false },
    { head:{ ...meta, 'accept-ranges':'none' } }, { headers:{ ...meta, 'accept-ranges':'none' } },
    { head:image, headers:image, kind:'image' }]) {
    const { object, calls } = await pair(assert.fail,options)
    const work = read(object, options.allow === false ? undefined : ()=>true)
    if (options.first === 'ab') await assert.rejects(work, { code:'INTEGRITY_FAILED' })
    else await assert.rejects(work, { code:'SOURCE_UNAVAILABLE' })
    assert.equal(calls.length,2)
  }
  const owner = new AbortController()
  const { object, calls } = await pair(assert.fail,{ owner:owner.signal })
  const res = await object.open(signal,()=>true)
  owner.abort()
  await assert.rejects(new Response(sourceBody(res)).text(), { code:'ABORTED' })
  assert.equal(calls.length,2)
})

test('RC8: refuse changed or ambiguous tail before consumption; preserve sanitized HTTP and policy diagnoses', async () => {
  for (const [status, patch, code = 'INTEGRITY_FAILED', url] of [
    [200,meta], [302,{}], [403,{},'SOURCE_RESTRICTED'], [412,{},'VERSION_CHANGED'], [416,{},'SOURCE_UNAVAILABLE'],
    [206,{ etag:'"changed"' },'VERSION_CHANGED'], [206,{ 'content-type':'video/webm' },'VERSION_CHANGED'],
    [206,{},'SOURCE_MISMATCH',target+'x'], [206,{ etag:`W/${tag}` }], [206,{ etag:null }],
    [206,{ 'content-encoding':'gzip' }], [206,{ 'transfer-encoding':'chunked' }], [206,{ 'content-length':null }],
    [206,{ 'content-length':'3' }], [206,{ 'content-type':'multipart/byteranges' }], [206,{ 'content-type':'video/mp4; a=b, text/html' }],
    ...['bytes 0-3/4','bytes 1-3/4','bytes 2-2/4','bytes 2-3/5','bytes 2-3/*','bytes 2-3/4, bytes 2-3/4',null]
      .map(value => [206,{ 'content-range':value }]),
  ]) {
    let canceled = false, pulls = 0
    const { object, calls } = await pair(() => {
      const body = new ReadableStream({ pull(out) { ++pulls; out.close() }, cancel() { canceled = true } }, { highWaterMark:0 })
      const headers = Object.entries({ ...tail,...patch }).filter(([,v]) => v !== null)
      const res = new Response(body, { status, headers, statusText:secret })
      if (url) Object.defineProperty(res,'url',{ value:url })
      return res
    })
    await assert.rejects(read(object,()=>true), error => {
      assert.equal(error.code,code)
      if (status >= 400) assert.ok(requestDetail(error).includes(`HTTP ${status}`))
      if (code === 'INTEGRITY_FAILED') assert.match(requestDetail(error),/原件传输.*同版尾段.*未整件重试/)
      return !error.message.includes(secret) && !error.cause
    })
    assert.deepEqual([calls.length,pulls,canceled], [3,0,true])
  }
  for (const data of ['c','cde',broken('c')]) {
    const { object, calls } = await pair(()=>suffix(data))
    await assert.rejects(read(object,()=>true), { code:typeof data === 'string' ? 'INTEGRITY_FAILED' : 'SOURCE_UNAVAILABLE' })
    assert.equal(calls.length,3)
  }
})

test('RC8: revocation while awaiting the suffix cancels a late body', async () => {
  const owner = new AbortController()
  let canceled = false
  const { object, calls } = await pair(({ signal }) => {
    owner.abort()
    assert.equal(signal.aborted,true)
    return suffix(new ReadableStream({ cancel() { canceled = true } }))
  }, { owner:owner.signal })
  await assert.rejects(read(object,()=>true), { code:'ABORTED' })
  assert.ok(canceled)
  assert.equal(calls.length,3)
})

test('RC8: one claim per approved ingest, shared across tracks, respecting both original budgets', async () => {
  for (const mode of ['default','bytes','requests','both']) {
    const gets = [], dir = join(root,mode)
    await mkdir(dir)
    const sources = { async resolve(_,opts) {
      const lock = kind => pin({ ...opts,allowed:publicHost },target+kind,kind)
      const item = { kind:'video', audioState:'separate', object:await lock('video'), audio:await lock('audio') }
      return { remote:true, plan:{ platform:'ytdlp', sourceId:'example', version:'approved', items:[item] } }
    } }
    const prepared = await resolvePlan('example', { signal,sources,async fetchImpl(url,init) {
      const kind = url === target+'audio' ? 'audio' : 'video', range = init.headers.Range
      const headers = { ...(range ? tail : meta), 'content-type':`${kind}/mp4` }
      if (init.method === 'HEAD') return new Response(null,{headers})
      gets.push([kind,range])
      return range ? new Response('cd',{status:206,headers}) : new Response(broken(),{headers})
    } })
    assert.equal(prepared.canResume,true)
    if (mode === 'requests') prepared.budget.requests = 299
    if (mode === 'bytes') prepared.budget.media = 3
    const task = { signal,dir,progress(){},reserve(){},checkpoint(){} }
    const failure = ['bytes','requests'].includes(mode) ? 'BUDGET_EXCEEDED' : 'SOURCE_UNAVAILABLE'
    await assert.rejects(ingest(prepared,task,{},mode === 'default' ? undefined : {resume:true}), {code:failure})
    assert.ok(prepared.budget.media >= 0 && prepared.budget.requests <= 300)
    if (mode === 'both') {
      assert.deepEqual(gets,[['video',undefined],['video','bytes=2-3'],['audio',undefined]])
      assert.equal(await readFile(join(dir,'object-0'),'utf8'),'abcd')
      assert.equal(prepared.budget.media,2)
    } else assert.deepEqual(gets,[['video',undefined]])
  }
})

test('RC8: Bili only recovers a strongly pinned entity and checks the original checksum after joining', async () => {
  const bvid = 'BV'+'1'.repeat(10), media = `https://fixture.bilivideo.com/v?key=${secret}`
  const replies = {
    view:{ bvid, aid:1, cid:2, videos:1, pages:[{ page:1,cid:2,duration:1 }] },
    nav:{ isLogin:false, wbi_img:{ img_url:'a'.repeat(32), sub_url:'b'.repeat(32) } }, v2:{ cid:2 },
    playurl:{ cid:2, has_audio:false, timelength:1000, accept_quality:[16], dash:{ duration:1, video:[{
      id:16,codecid:7,width:160,height:90,frameRate:6,baseUrl:media,backupUrl:['https://other.bilivideo.com/v'] }] } },
  }
  for (const mode of ['strong','checksum-only','wrong-checksum','no-mime']) {
    const gets = [], headers = { ...meta, 'content-md5':createHash('md5').update('abcd').digest('base64') }
    if (mode === 'checksum-only') delete headers.etag
    if (mode === 'no-mime') delete headers['content-type']
    const plan = await planBili(`https://www.bilibili.com/video/${bvid}`, { signal,async fetchImpl(url,init) {
      if (new URL(url).hostname === 'api.bilibili.com') return Response.json({ code:0, data:replies[new URL(url).pathname.split('/').at(-1)] })
      assert.equal(url,media)
      if (init.method === 'HEAD') return new Response(null,{headers})
      const h = new Headers(init.headers)
      gets.push([h.get('range'),h.get('if-match'),h.get('cookie'),init.redirect])
      if (h.has('range')) return suffix(mode === 'wrong-checksum' ? 'xy' : 'cd')
      return new Response(broken(),{headers})
    } })
    const object = plan.items[0].object
    const eligible = ['strong','wrong-checksum'].includes(mode)
    assert.equal(object.canResume,eligible)
    if (mode === 'strong') assert.equal(await read(object,()=>true),'abcd')
    else await assert.rejects(read(object,()=>true), { code:eligible ? 'INTEGRITY_FAILED' : 'SOURCE_UNAVAILABLE' })
    assert.deepEqual(gets,[[null,headers.etag ?? null,null,'error'],...(eligible ? [['bytes=2-3',tag,null,'error']] : [])])
  }
})

const tools = ['ffmpeg','ffprobe'].every(bin=>spawnSync(bin,['-version'],{stdio:'ignore',windowsHide:true}).status === 0)
test('RC8: explicit combined approval only, no CDN address or validator in prompts, original bytes and frames',
  {skip: !tools && 'requires FFmpeg and ffprobe'}, async t => {
    const file = join(root,'clip.mp4'), id = 'a'.repeat(24), source = `https://www.xiaohongshu.com/discovery/item/${id}`
    execFileSync('ffmpeg',['-v','error','-nostdin','-f','lavfi','-i','smptebars=size=160x90:rate=6:duration=1',
      '-an','-c:v','mpeg4','-bf','0',file],{windowsHide:true,timeout:20000})
    const bytes = await readFile(file), n = bytes.length, h = await harness(), gets = []
    t.after(h.stop)
    const note = { noteId:id, type:'video', title:'offline', hasAudio:false, video:{ consumer:{ originVideoKey:'clip.mp4' },
      capa:{duration:1},media:{stream:{ h264:[{width:80,height:44,masterUrl:'https://sns-video-bd.xhscdn.com/lower.mp4'}] }} } }
    t.mock.method(globalThis,'fetch',async (url,init)=>{
      if (url === source) return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify({noteData:{data:{noteData:note}}})};</script>`,
        {headers:{'content-type':'text/html'}})
      assert.equal(url,'https://sns-video-bd.xhscdn.com/clip.mp4')
      const headers = { ...meta,'content-length':String(n) }
      if (init.method === 'HEAD') return new Response(null,{headers})
      gets.push([h.approvals.length,init.headers.Range,init.headers['If-Match']])
      if (!init.headers.Range) return new Response(broken(bytes.subarray(0,73)),{headers})
      return new Response(bytes.subarray(73), {status:206,headers:{ ...headers,'content-length':String(n-73),'content-range':`bytes 73-${n-1}/${n}` }})
    })
    h.services.approval.request = ({reason}) => { h.approvals.push(reason); return h.approvals.length === 1 ? 'rejected' : 'allowed-once' }
    assert.equal((await h.call({action:'open',source,resume:true})).code,'INVALID_INPUT')
    assert.equal((await h.call({action:'open',source})).code,'APPROVAL_REJECTED')
    assert.deepEqual([h.jobs.size,gets.length],[0,0])
    const handle = await h.ready(source)
    assert.deepEqual(gets,[[2,undefined,tag],[2,`bytes=73-${n-1}`,tag]])
    assert.equal(h.approvals.length, 2)
    for (const reason of h.approvals) {
      assert.match(reason,/清单.*限一次.*原地址.*同一强版本标识.*尾段.*不整件重试/)
    }
    const {catalog} = await h.page(handle,{fields:['catalog']})
    assert.deepEqual([catalog.items[0].bytes,catalog.items[0].analysis.video.decoded],[n,6])
    const record = JSON.stringify([h.approvals,catalog])
    assert.ok(!record.includes('xhscdn.com') && !record.includes(tag.slice(1,-1)))
  })

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, root } from './observe-harness.mjs'

after(cleanup)
const { douyinCandidates, startDouyinDownload, UA_MOBILE } = await import('../lib/engines/douyin.mjs')
const { decorate } = await import('../lib/engines/acquire.mjs')
const { bindFfmpeg, createDownloadPlan } = await import('../lib/download-plan.mjs')
const { planDouyin } = await import('../lib/sources/native.mjs')
const { requestDetail, sourceCheck } = await import('../lib/sources/request.mjs')
const { failureDetail } = await import('../lib/observe/store.mjs')
const { resolvePlan, METADATA_LIMIT } = await import('../lib/observe/ingest.mjs')

const id = '7'.repeat(19), signal = new AbortController().signal
const secret = randomUUID(), etag = `"${secret}"`
const selector = 'https://aweme.snssdk.com/aweme/v1/play/?video_id=fixture&ratio='
const entry = selector + 'default', low = selector + '720p'
const cdn = `https://v3.douyinvod.com/fixture.mp4?key=${secret}`
const next = `https://v4.douyinvod.com/fixture.mp4?key=${secret}`
const work = (url = low) => ({ aweme_id:id, video:{ width:1920, height:1080, vid:'fixture',
  play_addr:{ uri:'fixture', url_list:[url], data_size: url === low ? 20 : 4 } } })
const headers = { 'content-type':'video/mp4', 'content-length':'4', etag }
const omit = (h, ...keys) => Object.fromEntries(Object.entries(h).filter(([k]) => !keys.includes(k)))
const first = { ...headers, 'content-length':'1', 'content-range':'bytes 0-0/4' }
const byte = (h = first, body = Buffer.from('a')) => new Response(body, { status:206, headers:h })
const status = (n, h) => new Response(null, { status:n, statusText:secret, headers:h })
const clean = data => assert.doesNotMatch(JSON.stringify(data), new RegExp(`${secret}|https?:|snssdk|douyinvod|cookie|authorization|fixture`, 'i'))
const GET = (url = entry) => [url, 'GET', 'bytes=0-0', null]
const whole = (url, tag = null) => [url, 'GET', null, tag]

function fixture(...responses) {
  const calls = [], modes = []
  const fetchImpl = async (url, opts) => {
    const h = new Headers(opts.headers)
    calls.push([url, opts.method, h.get('range'), h.get('if-match')])
    modes.push([opts.redirect, opts.credentials, h.get('accept-encoding'), h.has('cookie'), h.has('authorization'),
      h.get('user-agent'), h.get('referer'), opts.signal.aborted])
    const value = responses.shift()
    if (!value) throw Error('unexpected request')
    return typeof value === 'function' ? value(opts) : value
  }
  return {
    fetchImpl,
    save: (item = work(), active = signal) => douyinCandidates(item, id, { signal:active, fetchImpl }),
    observe: async (item = work(), active = signal) => (await planDouyin('', { signal:active, fetchImpl }, { id, item })).items[0],
    verify(expected) {
      assert.deepEqual(calls, expected)
      assert.deepEqual(modes, expected.map(() => ['manual','omit','identity',false,false,UA_MOBILE,'https://www.douyin.com/',false]))
    },
  }
}

async function refuses(promise, code, diagnosis) {
  await assert.rejects(promise, error => {
    assert.equal(error.code, code)
    if (diagnosis) assert.match(requestDetail(error), diagnosis)
    clean([error.message, failureDetail(error), error])
    return true
  })
}

async function download(f, item = work(), outcome = 'done', media) {
  const probe = new AbortController()
  const info = decorate(await douyinCandidates(item,id,{ signal:probe.signal, fetchImpl:f.fetchImpl,
    ...(media && { ffprobe:'ffprobe' }) }), 'douyin')
  const plan = bindFfmpeg(createDownloadPlan(info, { preset:'highest' }))
  clean(plan.manifest)
  probe.abort(Error(secret)) // A completed picker is not the job's lifetime.
  const job = await new Promise((resolve, reject) => {
    startDouyinDownload({ plan, outDir:join(root, randomUUID()) }, {
      onUpdate: job => { if (job.status !== 'running') resolve(job) },
    }).catch(reject)
  })
  clean(job)
  assert.equal(job.status, outcome, job.error)
  if (outcome === 'done') assert.deepEqual(await readFile(job.items[0].file), media || Buffer.from('abcd'))
  else {
    assert.equal(job.items[0].file, null)
    if (media) assert.match(job.error,/实测视频/)
  }
}

test('Douyin: identical complete clip, local resolution floor, and declared file identity before permanent commit', {
  skip:['ffmpeg','ffprobe'].some(b => spawnSync(b,['-version'],{ windowsHide:true }).status !== 0) && 'requires FFmpeg',
}, async () => {
  const file = join(root,'media.mp4')
  execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=s=160x96:r=5:d=1','-c:v','mpeg4','-n',file], { windowsHide:true })
  const data = await readFile(file)
  const full = () => new Response(data, { headers:{ 'content-length':String(data.length),'content-type':'video/mp4' } })
  const create = () => fixture(Response.redirect(cdn),byte({ ...omit(first,'etag'),'content-range':`bytes 0-0/${data.length}` },data.subarray(0,1)),full())
  const a = create(), b = create(), item = work()
  Object.assign(item.video,{ width:120,height:80 })
  const { object } = await a.observe(item)
  assert.deepEqual(Buffer.from(await (await object.open(signal)).arrayBuffer()),data)
  await download(b,item,'done',data)
  for (const f of [a,b]) f.verify([GET(),GET(cdn),whole(cdn)])
  for (const [width,height] of [[162,96],[160,98]]) {
    const f = create()
    Object.assign(item.video,{ width,height })
    await download(f,item,'error',data)
    f.verify([GET(),GET(cdn),whole(cdn)])
  }
  const direct = work(cdn)
  Object.assign(direct.video,{ width:160,height:96 })
  direct.video.play_addr.data_size = data.length
  const same = { ...direct.video.play_addr,width:160,height:96 }
  direct.video.bit_rate = [{play_addr:same}]
  await download(fixture(full()),direct,'done',data)
  for (const changes of [{width:90},{height:90},{data_size:data.length+1},{url_list:[next]}]) {
    const f = fixture()
    direct.video.bit_rate = [{play_addr:{...same,...changes}}]
    for (const action of ['save','observe']) await refuses(f[action](direct),changes.url_list ? 'QUALITY_UNVERIFIED' : 'SOURCE_MISMATCH')
    f.verify([])
  }
})

test('Douyin: save and observe use the same byte GET, final address and media GET; no HEAD, stale signals or credentials', async () => {
  for (const tag of [null, `W/${etag}`, etag]) {
    const stamp = h => tag ? { ...h,etag:tag } : omit(h,'etag')
    const create = () => fixture(Response.redirect(cdn), byte(stamp(first)), new Response('abcd', { headers:stamp(headers) }))
    const a = create(), b = create(), same = [GET(),GET(cdn),whole(cdn,tag === etag ? tag : null)]
    const row = await a.observe()
    a.verify(same.slice(0,2))
    assert.match(row.id, /^dy:orig:/)
    assert.deepEqual([row.object.bytes,row.object.canResume],[4,tag === etag])
    clean(row.object)
    assert.equal(await (await row.object.open(signal)).text(),'abcd')
    await download(b)
    a.verify(same); b.verify(same)
  }
})

test('Douyin: a direct listed file with a known size needs only one complete GET; otherwise measure it once', async () => {
  for (const known of [true,false]) {
    const file = work(cdn)
    delete file.video.play_addr.uri
    if (!known) delete file.video.play_addr.data_size
    const create = () => fixture(...(known ? [] : [byte(omit(first,'etag'))]),new Response('abcd',{ headers }))
    const a = create(), b = create(), same = [...(known ? [] : [GET(cdn)]),whole(cdn)]
    const row = await a.observe(file)
    assert.equal(row.id,'dy:file')
    assert.equal(await (await row.object.open(signal)).text(),'abcd')
    await download(b,file)
    a.verify(same); b.verify(same)
  }
})

test('Douyin: an ignored Range supplies only the length and is cancelled before the approved GET', async () => {
  let cancelled = 0, pulled = 0
  const ignored = () => new Response(new ReadableStream({ pull() { pulled++ }, cancel() { cancelled++ } },
    { highWaterMark:0 }), { headers:{'content-length':'4'} })
  const a = fixture(ignored(),new Response('abcd',{ headers })), b = fixture(ignored(),new Response('abcd',{ headers }))
  const { object } = await a.observe()
  assert.deepEqual([object.canResume,cancelled,pulled],[false,1,0])
  assert.equal(await (await object.open(signal)).text(),'abcd')
  await download(b)
  assert.deepEqual([cancelled,pulled],[2,0])
  for (const f of [a,b]) f.verify([GET(),whole(entry)])
  const chunked = { ...omit(first,'content-length','content-type'), 'transfer-encoding':'chunked' }
  const gap = fixture(byte(chunked),new Response('abcd',{headers}))
  const strong = (await gap.observe()).object
  assert.deepEqual([strong.bytes,strong.canResume],[4,false])
  assert.equal(await (await strong.open(signal)).text(),'abcd')
  gap.verify([GET(),whole(entry,etag)])
})

test('Douyin: no silent retry or splice on interrupted media without a strong validator', async () => {
  for (const tag of [null,`W/${etag}`]) {
    const stamp = h => tag ? { ...h,etag:tag } : omit(h,'etag')
    let requested = false
    const outage = () => {
      let sent = false
      return new Response(new ReadableStream({ pull(c) {
        if (sent) c.error(Object.assign(Error(secret),{code:'ECONNRESET'}))
        else { sent = true; c.enqueue(Buffer.from('ab')) }
      }}), {headers:stamp(headers)})
    }
    const a = fixture(byte(stamp(first)),outage()), b = fixture(byte(stamp(first)),outage())
    const { object } = await a.observe()
    const res = await object.open(signal, () => (requested = true))
    await assert.rejects(res.arrayBuffer())
    assert.equal(requested,false)
    await download(b,work(),'error')
    for (const f of [a,b]) f.verify([GET(),whole(entry)])
  }
})

test('Douyin: never change address, version or rendition after one-byte selection, even when the server drops If-Match', async () => {
  for (const [reply,code] of [
    [() => Response.redirect(next), 'INTEGRITY_FAILED'],
    [() => status(412),'VERSION_CHANGED'],[() => status(404),'SOURCE_UNAVAILABLE'],
    [() => new Response('abcd',{ headers:{ ...headers,etag:'"other"' } }),'VERSION_CHANGED'],
    [() => new Response('abcd',{ headers:omit(headers,'etag') }),'INTEGRITY_FAILED'],
    [() => new Response('abcd',{ headers:{ ...headers,'content-type':'video/webm' } }),'VERSION_CHANGED'],
  ]) {
    const a = fixture(Response.redirect(cdn),byte(),reply()), b = fixture(Response.redirect(cdn),byte(),reply())
    await refuses((await a.observe()).object.open(signal),code)
    await download(b,work(),'error')
    for (const f of [a,b]) f.verify([GET(),GET(cdn),whole(cdn,etag)])
  }
})

test('Douyin: rejected or contradictory preflights stop both consumers and identify the actual failure', async () => {
  for (const n of [400,401,403,404,405,407,408,410,412,416,429,451,500,501,502,503,504]) {
    const f = fixture(status(n))
    await refuses(f.observe(),[401,403,407,412,429,451].includes(n) ? 'SOURCE_RESTRICTED' : 'SOURCE_UNAVAILABLE',new RegExp(`首字节 GET HTTP ${n}`))
    f.verify([GET()])
  }
  for (const h of [{ 'www-authenticate':secret }, { 'retry-after':'30' }, { 'proxy-authenticate':secret }, {allow:'POST, PUT'}]) {
    const f = fixture(byte({...first,...h}))
    await refuses(f.observe(),'SOURCE_RESTRICTED',/GET HTTP 206.*(限制|Allow)/)
    f.verify([GET()])
  }
  for (const [changes,reason,body] of [
    [{etag:`W/${secret}`},/ETag/], [{etag:`${etag}, ${etag}`},/ETag.*不唯一/],
    [{'content-length':'0'},/Content-Length/], [{'content-length':'4e0'},/Content-Length/],
    [{'content-type':'text/html'},/Content-Type/], [{'content-encoding':'gzip'},/Content-Encoding/],
    [{'content-type':'application/json'},/Content-Type/], [{'transfer-encoding':'chunked'},/Transfer-Encoding/],
    [{'content-range':'bytes 0-1/4'},/Content-Range/], [{'content-range':'bytes 0-0/*'},/Content-Range/],
    [{'content-length':'2'},/Content-Length/], [{},/没有收到/,''], [{},/超过 1/,'ab'],
  ]) {
    for (const action of ['observe','save']) {
      const f = fixture(byte({...first,...changes},body))
      await refuses(f[action](),'INTEGRITY_FAILED', new RegExp(`GET HTTP 206.*${reason.source}`))
      f.verify([GET()])
    }
  }
})

test('Douyin: no off-site redirects, ambiguous selector, alias, or hidden change to another work or tier', async () => {
  for (const target of ['http://v3.douyinvod.com/test','https://127.0.0.1/test','https://v3.douyinvod.com.example.org/test',
    'https://user@v3.douyinvod.com/test', low, selector+'1080p', entry+'&ratio=default', entry+'&video_id=fixture',
    entry.replace('fixture','other'), entry.replace('ratio','Ratio'), next + '&ratio=720p', cdn + '#fragment']) {
    const f = fixture(Response.redirect(target))
    await refuses(f.observe(),'SOURCE_MISMATCH',/GET HTTP 302.*(Location|画质)/)
    f.verify([GET()])
  }
  const restricted = work()
  restricted.video.cover = { is_preview:true, url_list:[next] }
  const f = fixture(Response.redirect(next))
  await refuses(f.observe(restricted),'SOURCE_RESTRICTED',/GET HTTP 302.*限制/)
  f.verify([GET()])
  const bitrate = work()
  bitrate.video.bit_rate = [{ play_addr:{ width:640, height:360, url_list:[cdn] } }]
  const other = fixture(Response.redirect(cdn))
  await refuses(other.observe(bitrate),'SOURCE_MISMATCH',/HTTP 302.*画质/)
  other.verify([GET()])
  const mismatched = fixture({ status:206, redirected:true, url:next, headers:new Headers(first), body:null })
  await refuses(mismatched.observe(),'SOURCE_MISMATCH',/GET HTTP 206.*来源不符/)
  mismatched.verify([GET()])
  const malformed = work(), noIO = fixture()
  malformed.video.play_addr.url_list = {0:entry}
  await refuses(noIO.observe(malformed),'MISSING_REQUIRED')
  await refuses(noIO.save(malformed),'MISSING_REQUIRED')
  noIO.verify([])
  const conflict = fixture(byte({ ...first,'content-range':'bytes 0-0/3' }))
  await refuses(conflict.observe(work(entry)), 'SOURCE_MISMATCH', /GET HTTP 206.*字节.*清单/)
  conflict.verify([GET()])
  const huge = 1_000_000_001, create = () => fixture(byte({ ...first, 'content-range':`bytes 0-0/${huge}` }))
  assert.equal((await create().save()).videos[0].id,'dy:high:1080')
  assert.match((await create().observe()).id,/^dy:orig:/)
})

test('Douyin: finite redirect budget, cancellation, transport and metadata failures stay terminal', async () => {
  const hops = Array.from({ length:6 }, (_,i) => `${cdn}&hop=${i}`)
  const loop = fixture(...hops.map(url => Response.redirect(url)))
  await refuses(loop.observe(),'SOURCE_MISMATCH',/GET HTTP 302.*上限/)
  loop.verify([GET(),...hops.slice(0,-1).map(url => GET(url))])
  const revoked = new AbortController(), stopped = fixture(() => { revoked.abort(Error(secret)); return byte() })
  await refuses(stopped.observe(work(),revoked.signal),'ABORTED')
  stopped.verify([GET()])
  const exhausted = fixture(() => sourceCheck('BUDGET_EXCEEDED'))
  await refuses(exhausted.observe(), 'BUDGET_EXCEEDED')
  const timeout = fixture(() => { throw new DOMException(secret,'TimeoutError') })
  await refuses(timeout.observe(),'SOURCE_UNAVAILABLE', /GET.*超时/)
  const broken = new ReadableStream({ start(c) { c.error(Object.assign(Error(secret), { code:'ECONNRESET' })) } })
  const interrupted = fixture(byte(first,broken))
  await refuses(interrupted.observe(),'SOURCE_UNAVAILABLE', /GET HTTP 206.*连接失败或中断/)
  interrupted.verify([GET()])
})

test('Douyin: resolvePlan meters every hop and only the authorized byte before ingest', async () => {
  const page = `<script>window._ROUTER_DATA=${JSON.stringify({ loaderData:{ work:{ videoInfoRes:{item_list:[work()]} } } })}</script>`
  const f = fixture(Response.redirect(cdn),Response.redirect(next),byte())
  const counts = {}
  const prepared = await resolvePlan(`https://www.douyin.com/video/${id}`, { signal, counts, async fetchImpl(url, opts) {
    if (opts.method === 'POST') return new Response(null)
    if (new URL(url).hostname === 'www.iesdouyin.com') return new Response(page, { headers:{ 'content-type':'text/html' } })
    return f.fetchImpl(url, opts)
  } })
  f.verify([GET(),GET(cdn),GET(next)])
  assert.equal(counts.preflightRequests,5)
  assert.deepEqual([prepared.budget.requests,METADATA_LIMIT-prepared.budget.metadata,prepared.budget.media], [5, Buffer.byteLength(page)+1,4])
  clean(prepared.manifest)
})

test('Douyin: distinguish malformed detail responses from a media failure, without reflecting headers or the page', async () => {
  const type = { 'content-type':'text/html' }
  const script = s => new Response(`<script>window._ROUTER_DATA=${s}`,{ headers:type })
  for (const [response, reason] of [
    [status(204), /HTTP 204.*200/], [new Response(null,{headers:type}), /HTTP 200.*响应体/],
    [new Response(secret), /Content-Type/], [new Response(secret,{ headers:{ ...type,'content-range':secret } }), /Content-Range/],
    [new Response(secret,{ headers:{ ...type,'content-length':secret } }), /Content-Length 无效/],
    [new Response(secret,{ headers:{ ...type,'content-length':String(5<<20) } }), /Content-Length 超过/],
    [new Response(secret,{ headers:{ ...type,'content-length':'8' } }), /实收字节数.*Content-Length/],
    [new Response(Buffer.alloc((4<<20)+1),{ headers:type }), /响应体超过/],
    [script(secret), /HTTP 200.*_ROUTER_DATA.*不完整/],
    [script(`${secret}</script>`), /HTTP 200.*_ROUTER_DATA.*JSON/],
    [script(`{};</script>window._ROUTER_DATA=${secret}`), /HTTP 200.*_ROUTER_DATA.*重复/],
  ]) {
    const request = resolvePlan(`https://www.douyin.com/video/${id}`, { signal,
      fetchImpl: async (_, opts) => opts.method === 'POST' ? new Response(null) : response })
    await refuses(request, 'INTEGRITY_FAILED', new RegExp(`作品详情.*${reason.source}`))
  }
})

test('Douyin: announce only a verified numeric short-link target before anonymous registration, never on a bad redirect', async () => {
  for (const valid of [true,false]) {
    const events = []
    await assert.rejects(planDouyin('https://v.douyin.com/Offline/', { signal,
      onWork: (...args) => events.push(args),
      async fetchImpl(url, opts) {
        if (new URL(url).hostname === 'v.douyin.com') return Response.redirect(`https://www.douyin.com/video/${valid ? id : 'invalid'}?sig=${secret}`)
        if (opts.method === 'POST') { events.push('visitor'); return new Response(null) }
        events.push('detail'); return status(403)
      },
    }), { code:valid ? 'SOURCE_RESTRICTED' : 'SOURCE_MISMATCH' })
    assert.deepEqual(events, valid ? [[id],'visitor','detail'] : [])
  }
})

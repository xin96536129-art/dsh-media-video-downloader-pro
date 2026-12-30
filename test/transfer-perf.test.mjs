import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { setImmediate as tick, setTimeout as wait } from 'node:timers/promises'
import { jpeg } from './artwork.mjs'

const parent = await realpath(tmpdir())
const root = await mkdtemp(join(parent, 'transfer-check-'))
Object.assign(process.env, { DSH_HOME:join(root,'dsh'), DSH_PROFILE:'offline', DSH_PROFILE_DIR:join(root,'dsh','profiles','offline'),
  VLENS_WORK_DIR:join(root,'work'), VLENS_NO_AUTOPRUNE:'1', HOME:root, USERPROFILE:root, TEMP:root, TMP:root, TMPDIR:root })
for (const key of Object.keys(process.env)) if (/^(?:https?|all|no)_proxy$/i.test(key)) delete process.env[key]
process.env.NO_PROXY = '*'
after(async () => {
  assert.equal(dirname(await realpath(root)),parent)
  assert.match(basename(root),/^transfer-check-/)
  await rm(root,{recursive:true,force:true,maxRetries:3})
})
const { streamResponseToFile } = await import('../lib/engines/stream.mjs')
const { startMediaJob, downloadStream } = await import('../lib/engines/native-transfer.mjs')
const { publishFile } = await import('../lib/engines/publish.mjs')
const { getJob, cancelJob } = await import('../lib/jobs.mjs')
const { sealed } = await import('../lib/sources/saved.mjs')
const { startDirect } = await import('../lib/media.mjs')
const { run } = await import('../lib/runtime.mjs')
const { captureMeasurement } = await import('../lib/engines/media-meta.mjs')
const signal = new AbortController().signal
const dir = () => mkdtemp(join(root, 'case-'))
const urls = ['https://cdn.invalid/a','https://cdn.invalid/b']

test('stream: byte result, verified publication, exclusive target and no mirror retry on local failure', async t => {
  const folder = await dir(), target = join(folder,'video.mp4')
  await writeFile(target,'existing')
  let saved, verified, requests = 0
  const bytes = Buffer.alloc(1500000, 11)
  const count = await streamResponseToFile(new Response(bytes), target, {
    signal,expectedBytes:bytes.length, verify: async temp => { verified = temp; assert.deepEqual(await readFile(temp),bytes) },
    publish:async (temp,path,active) => {
      assert.equal(temp,verified); assert.equal(path,target); assert.equal(active,signal)
      saved = await publishFile(temp,path,active)
    },
  })
  assert.equal(count,bytes.length); assert.notEqual(saved,target)
  assert.equal(await readFile(target,'utf8'),'existing'); assert.deepEqual(await readFile(saved),bytes)
  t.mock.method(globalThis,'fetch',async () => { requests++; return new Response(bytes) })
  await assert.rejects(downloadStream(urls,target,{},null,signal,'follow',undefined,'transfer',bytes.length,
    async () => { throw new Error('commit failed') }), /commit failed/)
  assert.equal(requests,1)
  const controller = new AbortController()
  await assert.rejects(streamResponseToFile(new Response(bytes),target, {signal:controller.signal,
    onProgress:() => controller.abort(),publish:() => assert.fail('aborted publication')}))
  assert.deepEqual((await readdir(folder)).sort(),[basename(saved),basename(target)].sort())
})

test('stream: early abort, early read error and existing staging paths never leave or delete unrelated files',async t=>{
  const folder=await dir(), target=join(folder,'target.mp4')
  await assert.rejects(streamResponseToFile(new Response('before'),target,{signal:AbortSignal.abort()}))
  const broken = new ReadableStream({start(c){c.error(new Error('broken'))}})
  await assert.rejects(streamResponseToFile(new Response(broken),target),/broken/)
  t.mock.method(Date,'now',()=>12345);t.mock.method(Math,'random',()=>0.5)
  const temp=`${target}.${process.pid}-12345-${(0.5).toString(36).slice(2,8)}.part`
  await writeFile(temp,'not ours')
  await assert.rejects(streamResponseToFile(new Response('new'),target),{code:'EEXIST'})
  assert.equal(await readFile(temp,'utf8'),'not ours')
  assert.deepEqual(await readdir(folder),[basename(temp)])
})

function album(folder, labels, receipt) {
  const done = Promise.withResolvers()
  const images = labels.map((label,i) => ({id:String(i),label,url:'https://cdn.invalid/'+i}))
  const job = startMediaJob('xhs', {outDir:folder,pick:{ imageIds:images.map(x=>x.id) }, afterTransfer:receipt},
    {title:'fixture',noteId:'generated',images}, data=>{ if(data.status!=='running') done.resolve(data) }, {})
  return {id:job.id,done:done.promise}
}

test('album: bounded requests, ordered body consumption and receipts; collisions and rate limit do not cause retries', {timeout:10000}, async t => {
  const folder=await dir(), head=Promise.withResolvers(), full=Promise.withResolvers()
  const calls=[],pulls=[], saved=[], labels=['A/B','A:B','rate','bad','A\\B','last']
  const photo=i=>Buffer.concat([jpeg,Buffer.from([i])])
  t.mock.method(globalThis,'fetch',async url=>{
    const i=Number(new URL(url).pathname.slice(1)); calls.push(i)
    if(i===0) await head.promise
    if(i===2) { full.resolve(); return new Response(null,{status:429}) }
    return new Response(new ReadableStream({pull(out){ pulls.push(i);out.enqueue(i===3?jpeg.subarray(0,-2):photo(i));out.close() }},{highWaterMark:0}))
  })
  const task=album(folder,labels,job=>{saved.push(...job.items.filter(x=>x.status==='done').map(x=>x.label))})
  await full.promise; await tick()
  assert.deepEqual(calls,[0,1,2]);assert.deepEqual(pulls,[])
  head.resolve()
  const job=await task.done
  assert.equal(job.status,'done');assert.equal(job.partial,true);assert.equal(sealed(getJob(task.id)),false)
  assert.deepEqual(calls,[0,1,2,3,4,5]);assert.deepEqual(pulls,[0,1,3,4,5]);assert.deepEqual(job.items.map(i=>i.label),labels)
  assert.deepEqual(job.items.map(i=>i.status),['done','done','error','error','done','done'])
  assert.match(job.items[2].error,/429/);assert.deepEqual(saved,[labels[0],labels[1],labels[4],labels[5]])
  for(const i of [0,1,4,5]) assert.deepEqual(await readFile(job.items[i].file),photo(i))
  assert.equal((await readdir(folder)).length,4)
})

test('album: cancellation drains late and already-open responses before receipts, with no further requests', {timeout:10000}, async t => {
  const folder=await dir(), head=Promise.withResolvers(), ready=Promise.withResolvers(), drained=Promise.withResolvers(), release=Promise.withResolvers()
  const calls=[],closed=[]
  let receipt=false
  t.mock.method(globalThis,'fetch',async url=>{
    const i=Number(new URL(url).pathname.slice(1));calls.push(i)
    if(i===0)await head.promise
    if(i===2)ready.resolve()
    return new Response(new ReadableStream({async cancel(){closed.push(i);if(i===2){drained.resolve();await release.promise}}},{highWaterMark:0}))
  })
  const task=album(folder,['one','two','three','four'],()=>{receipt=true})
  await ready.promise;await tick();assert.equal(cancelJob(task.id),true);head.resolve()
  await drained.promise;assert.equal(receipt,false);assert.equal(getJob(task.id).status,'running')
  release.resolve();const job=await task.done
  assert.equal(job.status,'canceled');assert(receipt);assert.deepEqual(calls,[0,1,2]);assert.deepEqual(closed.sort(),[0,1,2])
  assert.deepEqual(await readdir(folder),[])
})

test('album: queued headers wait without spending the body budget; header time still counts', {timeout:10000}, async t=>{
  const folder=await dir(), reads=Array.from({length:4},()=>Promise.withResolvers())
  const fourth=Promise.withResolvers(), headers=Promise.withResolvers(), requests=[],aborts=[]
  let clock=0
  t.mock.timers.enable({apis:['setTimeout']})
  t.mock.method(performance,'now',()=>clock)
  function advance(n){clock+=n;t.mock.timers.tick(n)}
  t.mock.method(globalThis,'fetch',async(url,{signal})=>{
    const i=Number(new URL(url).pathname.slice(1));requests.push(i)
    if(i===3){fourth.resolve();await headers.promise}
    return new Response(new ReadableStream({
      start(out){signal.addEventListener('abort',()=>{aborts.push(i);out.error(signal.reason)},{once:true})},
      pull(out){reads[i].resolve(()=>{out.enqueue(jpeg);out.close()})},
    },{highWaterMark:0}),{headers:{'Content-Length':String(jpeg.length)}})
  })
  const task=album(folder,['one','two','three','four'])
  const first=await reads[0].promise
  await tick();advance(29000);first()
  await fourth.promise
  const second=await reads[1].promise
  advance(12000);headers.resolve();await tick();advance(17000);second()
  const third=await reads[2].promise
  advance(29000);assert.deepEqual(aborts,[]);third()
  await reads[3].promise
  advance(17999);assert.deepEqual(aborts,[]);advance(1)
  const job=await task.done
  assert.deepEqual(aborts,[3]);assert.deepEqual(requests,[0,1,2,3]);assert(job.partial)
  assert.deepEqual(job.items.map(x=>x.status),['done','done','done','error'])
  assert.match(job.items[3].error,/超时/);assert.equal((await readdir(folder)).length,3)
})

test('direct: a failed transfer cannot delete a foreign file named after the public job ID',async()=>{
  const downloadDir=await dir(), gate=Promise.withResolvers()
  const plan={ffmpeg:'unused',title:'fixture',video:{url:urls[0]}}
  const {id}=startDirect({plan,cfg:{downloadDir},run:async()=>{await gate.promise;return {code:1}}})
  const name=`stream-${id}.mp4.part`
  await writeFile(join(downloadDir,name),'not ours');gate.resolve()
  const job=getJob(id),limit=Date.now()+5000
  while(job.status==='running'&&Date.now()<limit)await wait(5)
  assert.equal(job.status,'error');assert.deepEqual(await readdir(downloadDir),[name])
  assert.equal(await readFile(join(downloadDir,name),'utf8'),'not ours')
})

test('direct and Bilibili: copy valid tracks, reject truncated video or audio without publication', {timeout:45000}, async t=>{
  const opts={windowsHide:true,timeout:10000,encoding:'utf8'}
  for(const bin of ['ffmpeg','ffprobe']) if(spawnSync(bin,['-version'],opts).status!==0)return t.skip('requires '+bin)
  const media=await dir(),mp4=join(media,'mix.mp4'),video=join(media,'video.mp4'),audio=join(media,'audio.m4a')
  const ff=args=>execFileSync('ffmpeg',['-nostdin','-v','error',...args],opts)
  ff(['-f','lavfi','-i','testsrc2=s=160x96:rate=24:duration=3','-f','lavfi','-i','sine=frequency=997:sample_rate=48000:duration=3',
    '-c:v','mpeg4','-q:v','3','-c:a','aac','-movflags','+faststart',mp4])
  ff(['-i',mp4,'-map','0:v:0','-c','copy','-movflags','+faststart',video,'-map','0:a:0','-c','copy','-movflags','+faststart',audio])
  const probe=file=>JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-of','json',file],opts)).streams
  const hash=file=>ff(['-i',file,'-map','0:v:0?','-map','0:a:0?','-c','copy','-f','streamhash','-hash','sha256','-'])
  const [v,a]=probe(mp4),files={mix:await readFile(mp4),video:await readFile(video),audio:await readFile(audio)}
  files.short=files.mix.subarray(0,Math.floor(files.mix.length*.58))
  files.cut=files.audio.subarray(0,Math.floor(files.audio.length*.58))
  const server=createServer((req,res)=>{
    const data=files[req.url.slice(1)]
    if(!data)return res.writeHead(404).end()
    res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':data.length});res.end(data)
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const base='http://127.0.0.1:'+server.address().port+'/'
  try {
    for(const [file,sound,ok] of [['video','',true],['mix','',true],['video','audio',true],['short','',false],['video','cut',false]]){
      const downloadDir=await dir()
      const plan={ffmpeg:'ffmpeg',title:'generated',video:{url:base+file,...captureMeasurement('ffprobe',v,file==='video'?null:a)},audio:sound?{url:base+sound}:null}
      const started=startDirect({plan,run,cfg:{downloadDir}});assert.equal(started.status,'running')
      const job=getJob(started.id),limit=Date.now()+10000
      try { while(job.status==='running'&&Date.now()<limit)await wait(5) } finally { if(job.status==='running') cancelJob(job.id) }
      assert.equal(job.status,ok?'done':'error',file+': '+(job.error||''));assert.equal(sealed(job),ok)
      const output=await readdir(downloadDir);assert.equal(output.length,ok?1:0)
      if(ok){const path=resolve(downloadDir,output[0]);assert.equal(job.items[0].file,path);assert.equal(hash(path),hash(file==='video'&&!sound?video:mp4))}
    }
  } finally { server.close();server.closeAllConnections() }

  // Unknown input lengths: a playable prefix is not a complete DASH track.
  const { startDownload }=await import('../lib/engines/bili.mjs')
  const { createDownloadPlan,bindFfmpeg }=await import('../lib/download-plan.mjs')
  const info={source:'bilibili',title:'test',bvid:'BV0123456789',videos:[{id:'v',url:urls[0]}],audios:[{id:'a',url:urls[1]}]}
  let cut
  t.mock.method(globalThis,'fetch',async url=>{
    const key=url===urls[0]?'video':'audio',data=files[key]
    return new Response(key===cut?data.subarray(0,Math.floor(data.length*.58)):data)
  })
  for(const [mode,part] of [['video',''],['video','video'],['video','audio'],['audio','audio']]){
    cut=part
    const outDir=await dir(),plan=bindFfmpeg(createDownloadPlan(info,{mode}),'ffmpeg')
    const end=Promise.withResolvers()
    await startDownload({plan,outDir},{onUpdate(job){if(job.status!=='running')end.resolve(job)}})
    const job=await end.promise
    assert.equal(job.status,part?'error':'done',mode+': '+part)
    assert.equal((await readdir(outDir)).length,part?0:1)
    if(part){assert.match(job.error,/ffmpeg/i);assert.ok(!job.items[0].file)}
    else assert.equal(hash(job.items[0].file),hash(mp4))
  }
})

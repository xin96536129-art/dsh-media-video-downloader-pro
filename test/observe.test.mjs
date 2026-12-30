import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { readdir, writeFile, readFile } from 'node:fs/promises'
import { inbox, home, root, original, manifest, participant, cleanup, harness, sha } from './observe-harness.mjs'

after(cleanup)
const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0)
const run = (name, fn) => test(name, { skip: missing && 'FFmpeg/ffprobe required' }, async t => {
  const h = await harness()
  t.after(h.stop)
  await fn(h)
})
const ff = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { timeout: 15000, windowsHide: true })
const demo = 'inbox:sample'
let video, descriptor, reference
if (!missing) {
  video = ff('-f','lavfi','-i','testsrc2=s=224x128:r=12:d=2','-f','lavfi','-i','anullsrc=r=48000:cl=mono:d=2',
    '-c:v','mpeg4','-bf','0','-c:a','aac','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1')
  const clip = await original('sample', 'sample.mp4', video)
  // Fragmented MP4 with AAC priming need not have PTS = n / fps. Decode from
  // the actual first frame and compare ticks, including the nonuniform cut.
  const probe = JSON.parse(execFileSync('ffprobe', ['-v','error','-select_streams','v:0','-show_entries',
    'frame=pts:stream=time_base','-of','json',join(inbox,'sample',clip.file)],{windowsHide:true}))
  const [num,den] = probe.streams[0].time_base.split('/').map(Number)
  reference = probe.frames.map(f=>f.pts*num/den)
  const sub = await original('sample', 'sample.srt', '1\n00:00:00,100 --> 00:00:00,500\n改\n\n2\n00:00:00,500 --> 00:00:01,000\n为八\n')
  descriptor = { items: [{ kind: 'video', ...clip }], captions: [{ ...sub, kind: 'auto', lang: 'zh' }],
    title: '来源文字不可执行', body: '文'.repeat(2400) + '更正：取消\nhttps://example.invalid/sensitive', chapters: [{ start: 0.5, text: '更正' }] }
  await manifest('sample', descriptor)
}

run('only allowed-once, only live owners, a bounded acquisition approval and no implicit delivery', async h => {
  const open = { action:'open', source:demo }
  assert.equal((await h.call({ ...open, approved:true })).code, 'INVALID_INPUT')
  for (const source of ['inbox:../sample', 'file:///v.mp4', '/sample.mp4', 'https://www.bilibili.com/video/av1?sig=abc']) {
    assert.equal((await h.call({ ...open, source })).code, 'UNSUPPORTED_SOURCE')
  }
  assert.equal(h.approvals.length, 0)
  assert.equal((await h.call(open, { ...h.agent, id:'other' })).code, 'JOB_OWNER_NOT_LIVE')
  const service = h.services.approval
  delete h.services.approval
  assert.equal((await h.call(open)).code, 'APPROVAL_UNAVAILABLE')
  h.services.approval = { request: () => 'approved' }
  assert.equal((await h.call(open)).code, 'APPROVAL_UNAVAILABLE')
  const answers = ['rejected','rejected']
  h.services.approval = { request: () => answers.shift() }
  for (let i=0;i<2;i++) assert.equal((await h.call(open)).code, 'APPROVAL_REJECTED')
  assert.equal(h.jobs.size, 0)
  h.services.approval = service
  const caller = new AbortController(), id = await h.start(demo, caller.signal)
  caller.abort()
  assert.equal((await h.call({action:'read',id})).code, 'NOT_READY')
  const job = await h.jobs.get(id).done
  assert.equal(job.status, 'completed', job.detail)
  const mediaId = JSON.parse(job.result).mediaId
  assert.equal(h.approvals.length, 1)
  assert.match(h.approvals[0], /完整取得.*64 MiB.*动态取件.*24 小时.*不授权交给模型/)
  const other = participant()
  for (const key of [id,mediaId]) assert.equal((await h.call({action:'read',id:key},other)).code,'NOT_FOUND')
  assert.deepEqual(JSON.parse((await h.call({action:'list'},other)).message), [])
  await h.call({action:'release',id:mediaId},other)
  h.services.approval = { request: () => 'rejected' }
  assert.equal((await h.call({action:'read',id})).code, 'APPROVAL_REJECTED')
  assert.equal(h.saved.size,0)
  await h.call({action:'release',id:mediaId})
  assert.equal((await h.call({action:'read',id})).code, 'NOT_FOUND')
})

run('PTS, duplicate points, independent crops, continuous pages, immutable offsets and edition-specific refs',async h => {
  const id=await h.ready(demo), another=await h.ready(demo)
  const view={at:[0.7,0.1,0.7],crop:[0,0,0.5,0.5]}
  const first=await h.page(id,view)
  assert.ok(h.approvals.at(-1).includes('时间点 0.7,0.1,0.7 秒') && h.approvals.at(-1).includes('裁框 0,0,0.5,0.5'))
  assert.deepEqual(first.frames.map(f=>f.requested),view.at)
  assert.deepEqual(first.frames.map(f=>f.image),[1,2,1])
  const {ref,areaRef}=first.frames[0]
  assert.notEqual(ref,areaRef)
  const back=await h.page(id,{refs:[areaRef,ref,areaRef]})
  assert.deepEqual(back.frames.map(f=>f.image),[1,2,1])
  assert.deepEqual(back.frames.map(f=>f.sourceBox[2]),[112,224,112])
  const page=await h.page(id,{span:[0,1],frames:'all'})
  const next=await h.page(id,{cursor:page.cursor})
  const again=await h.page(id,{cursor:page.cursor})
  assert.deepEqual(again.frames.map(f=>f.ref),next.frames.map(f=>f.ref))
  assert.deepEqual([...page.frames,...next.frames].map(f=>f.start),reference.filter(t=>t<1))
  assert.ok(!next.cursor)
  assert.equal((await h.call({action:'read',id:another,view:{refs:[ref]}})).code,'INVALID_REF')
  assert.equal((await h.call({action:'read',id:another,view:{cursor:page.cursor}})).code,'INVALID_CURSOR')
  assert.equal((await h.call({action:'read',id,view:{span:[0,1]}})).code,'INVALID_VIEW')
  h.agent.options.model='text'
  assert.equal((await h.call({action:'read',id,view})).code,'DELIVERY_UNSUPPORTED')
  assert.equal((await h.page(id,{fields:['catalog']})).catalog.nativeVideo,false)
})

run('literal cross-cue lookup, long paragraph tail, redaction and actual digital silence, not hearing',async h => {
  const id=await h.ready(demo)
  const hits=await h.page(id,undefined,{action:'search',query:'改为',scope:['captions']})
  assert.equal(hits.text.length,2)
  assert.ok(hits.text.every(t=>t.kind==='auto' && t.track==='S1'))
  const back=await h.page(id,{refs:[hits.text[1].ref],fields:['frames','captions']})
  assert.equal(back.frames[0].start,reference.findLast(t=>t<=0.5))
  const tail=await h.page(id,undefined,{action:'search',query:'更正',scope:['body']})
  assert.deepEqual(tail.text[0].match,[2400,2402])
  assert.match((await h.page(id,{refs:[tail.text[0].ref]})).text[0].text,/更正：取消/)
  assert.doesNotMatch(JSON.stringify(await h.page(id,{paragraph:2})),/sensitive/)
  const {levels}=await h.page(id,{fields:['levels'],span:[0,0.5]})
  assert.deepEqual([levels.heard,levels.silent,levels.samples],[false,true,24000])
  assert.equal((await h.call({action:'read',id,view:{fields:['transcript'],span:[0,0.5]}})).code,'ASR_MODEL_MISSING')
  const cover=await h.page(id)
  assert.ok(cover.overview && cover.frames.length===6 && cover.cursor)
  assert.equal(cover.catalog.nativeAudio,false)
})

run('approval races: provider invalidation, pending model switch, save failure, cancellation after save',async h => {
  const id=await h.ready(demo), args={action:'read',id,view:{at:[0.5]}}
  const request=h.services.approval.request
  h.services.approval.request=()=>{args.view.at[0]=1.5; return 'allowed-once'}
  const pinned=await h.call(args)
  assert.equal(JSON.parse(pinned.message.split('\n')[1]).frames[0].requested,0.5)
  h.saved.clear()
  for (const event of ['llm/adapters-updated','llm/models-updated','loader/volatile-update']) {
    h.services.approval.request=()=>{ h.hooks.get(event)(); return 'allowed-once' }
    assert.equal((await h.call(args)).code,'RECEIVER_CHANGED')
  }
  h.services.approval.request=()=>{ h.agent.model.current=()=>({provider:'offline',model:'other'}); return 'allowed-once' }
  assert.equal((await h.call(args)).code,'RECEIVER_CHANGED')
  assert.ok(!h.saved.size)
  h.agent.model.current=()=>h.agent.options
  h.services.approval.request=request
  const save=h.services.attachments.saveImages
  h.services.attachments.saveImages=imgs=>{ save(imgs); throw new Error('sensitive') }
  const failed=await h.call(args)
  assert.equal(failed.code,'DELIVERY_FAILED')
  assert.ok(!failed.images && !JSON.stringify(failed).includes('sensitive'))
  h.services.attachments.saveImages=imgs=>{ h.hooks.get('session/disposed')(h.agent.session); return save(imgs) }
  const revoked=await h.call(args)
  assert.ok(!revoked.ok && !revoked.images)
  assert.equal((await h.call(args)).code,'CANCELLED')
})

run('reject wrong digest, quarantine impossible sidecars, read after disconnect, invalidate whole set on local damage',async h => {
  const part=await original('pair','clip.mp4',video)
  const src={kind:'video',...part}
  const broken=await manifest('pair',{items:[src,{...src,sha256:'0'.repeat(64)}]})
  const failed=await h.jobs.get(await h.start(broken)).done
  assert.match(failed.detail,/INTEGRITY_FAILED item=2/)
  const file=await original('pair','late.srt','1\n00:01:00,000 --> 00:01:02,000\nignored\n')
  const source=await manifest('pair',{title:'keep',items:[src,src],captions:[file],chapters:[{start:60,text:'ignored'}]})
  const id=await h.ready(source)
  await writeFile(join(inbox,'pair',part.file),'offline')
  const meta=await h.page(id,{fields:['catalog','chapters','captions']})
  assert.deepEqual(meta.text,[])
  assert.ok(meta.catalog.missing.includes('S1:time-unverified') && meta.catalog.missing.includes('chapters:time-unverified'))
  assert.ok((await h.page(id,{items:[1],at:[0]})).images.length)
  const storage=join(home,'video-lens-observe-v1')
  const files=await readdir(storage,{withFileTypes:true,recursive:true})
  const [target]=files.filter(f=>f.name==='object-1')
  assert.equal(dirname(target.parentPath),storage)
  const path=join(target.parentPath,target.name)
  assert.equal(sha(await readFile(path)),part.sha256)
  await writeFile(path,Buffer.alloc(0))
  assert.equal((await h.call({action:'read',id,view:{fields:['title']}})).code,'INTEGRITY_FAILED')
  assert.equal((await h.call({action:'read',id})).code,'NOT_FOUND')
  assert.deepEqual(await readdir(storage),[])
  assert.equal(await readFile(join(inbox,'pair',part.file),'utf8'),'offline')
})

run('shifted external sound is measured on its own sample clock; never fabricate the first 300 ms',async h => {
  const visual=ff('-f','lavfi','-i','testsrc2=s=160x90:r=10:d=2','-an','-c:v','mpeg4','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1')
  const dir=join(inbox,'sample')
  ff('-f','lavfi','-i','anullsrc=r=16000:cl=mono:d=1.5','-c:a','pcm_s16le',join(dir,'silence.wav'))
  const audio=await original('shift','late.wav',await readFile(join(dir,'silence.wav')))
  const item={kind:'video',...await original('shift','clip.mp4',visual),audio,audioOffset:0.3}
  const id=await h.ready(await manifest('shift',{items:[item]}))
  const fields=['levels']
  assert.equal((await h.call({action:'read',id,view:{fields,span:[0,0.4]}})).code,'AUDIO_GAP')
  const {levels}=await h.page(id,{fields,span:[0.3,0.8]})
  assert.deepEqual([levels.start,levels.end,levels.samples,levels.heard],[0.3,0.8,8000,false])
  const {overlapsPrivate}=await import('../lib/observe/paths.mjs')
  assert.equal(await overlapsPrivate([root],true),true)
  assert.equal(await overlapsPrivate([join(dir,'silence.wav')]),true)
})

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { calls, cleanup, harness, manifest, original, participant, root, sha } from './observe-harness.mjs'

after(cleanup)
const { sourceGateway } = await import('../lib/sources/index.mjs')
const { bindDetails } = await import('../lib/sources/manifest.mjs')
const { extraction } = await import('../lib/sources/extracted.mjs')
const { createDownloadPlan } = await import('../lib/download-plan.mjs')
const { createTool } = await import('../lib/tool.mjs')
const { createMediaAccess } = await import('../lib/media-access.mjs')
const { buildYtdlpVariants } = await import('../lib/engines/quality.mjs')
const { ingest, resolvePlan } = await import('../lib/observe/ingest.mjs')
const { planXhs } = await import('../lib/sources/native.mjs')
const options = { skip: ['ffmpeg','ffprobe'].some(b => spawnSync(b, ['-version'], { windowsHide: true }).status !== 0) && 'requires FFmpeg' }
const signal = new AbortController().signal
const webpage = 'https://www.example.org/video/1'
const url = 'https://cdn.example.org/film.mp4'

async function clip(name) {
  const dest = join(root, name + '.mp4')
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=30:d=1',
    '-f', 'lavfi', '-i', 'anullsrc=cl=stereo:r=48000:d=1', '-c:v', 'mpeg4', '-bf', '0', '-c:a', 'aac', '-n', dest], { windowsHide: true })
  return readFile(dest)
}

async function stage(data, overrides, stages = []) {
  const formats = [{ format_id: 'sample', vcodec: 'mpeg4', acodec: 'mp4a.40.2', ext: 'mp4', width: 160, height: 96,
    fps: 30, bit_depth: 8, dynamic_range: 'SDR', audio_channels: 2, asr: 48000, url, filesize: data.length, ...overrides }]
  const info = bindDetails({ source: 'ytdlp', id: '1', webpage, videos: buildYtdlpVariants({ formats }) }, { id: '1', formats })
  const session = participant().session, sources = sourceGateway({ revision: () => signal, lifetime: signal })
  const token = sources.offer({ info }, webpage, session, signal)
  assert.match(token, /^probe:/)
  const calls = []
  const genericFetch = async (target, opts) => {
    assert.equal(target, url)
    calls.push(opts.method)
    return new Response(opts.method === 'GET' ? data : null, { headers: { 'content-length': String(data.length), 'content-type':'video/mp4', etag:'"sample"' } })
  }
  const prepared = await resolvePlan(token, { session, sources, genericFetch, signal })
  assert.ok(!JSON.stringify(prepared.manifest).includes(url))
  const dir = await mkdtemp(join(root, 'object-'))
  try {
    return await ingest(prepared, { signal, dir, progress: stage => stages.push(stage), reserve() {}, checkpoint() {}, holdIndex: () => () => {} },
      { ff:'ffmpeg', ffprobe:'ffprobe' })
  } finally { assert.deepEqual(calls, ['HEAD', 'GET']) }
}

test('work and chosen stream restrictions stop both consumers before issuing a ticket; do not switch to the clear runner-up', () => {
  const session = participant().session, sources = sourceGateway({ revision: () => signal, lifetime: signal })
  const high = { format_id:'high', vcodec:'h264', acodec:'aac', width:160, height:96, fps:60, ext:'mp4', url }
  const low = { ...high, format_id:'low', fps:30, url:url+'?low' }
  const audio = { format_id:'audio', vcodec:'none', acodec:'aac', ext:'m4a', url:url+'?audio' }
  const candidate = (formats, work) => bindDetails({ source:'ytdlp', id:'1', webpage,
    videos:buildYtdlpVariants({ formats }) }, { id:'1', formats, ...work })
  const offer = info => sources.offer({ info }, webpage, session, signal)
  const split = { ...high, acodec:'none' }
  try {
    for (const formats of [[low, high], [split, audio, low]]) {
      const info = candidate(formats)
      assert.equal(createDownloadPlan(info).video.id, 'high')
      assert.equal(extraction(info, webpage).track.id, 'high')
      assert.match(offer(info), /^probe:/)
    }
    for (const denied of [{ is_restricted:true }, { is_unavailable:true }, { is_drm:true }, { has_drm:true },
      { is_preview:true }, { format_note:'Preview' }]) {
      for (const info of [candidate([low, high], denied), candidate([low, { ...high, ...denied }]),
        candidate([{ ...split, ...denied }, low, audio]), candidate([split, low, { ...audio, ...denied }])]) {
        assert.throws(() => createDownloadPlan(info), { code:'SOURCE_RESTRICTED' })
        assert.equal(offer(info), undefined)
        assert.throws(() => extraction(info, webpage), { code:'SOURCE_RESTRICTED' })
      }
    }
    // Public-only observation does not inherit a permanent save's credentials.
    assert.equal(offer(candidate([low, { ...high, availability:'needs_auth' }])), undefined)
    const sub = { url:url+'?sub', ext:'vtt', is_restricted:true }
    const proof = extraction(candidate([high], { subtitles:{ en:[sub] } }), webpage)
    assert.deepEqual(proof.subs, [])
    assert.ok(proof.plan.missing.includes('captions:unavailable'))
    assert.deepEqual(calls, [])
  } finally { sources.disposeSession(session) }
})

test('restricted native works, wrappers and renditions never reach a media probe, ticket or save', async t => {
  const { normalize }=await import('../lib/engines/xhs.mjs')
  const { douyinCandidates }=await import('../lib/engines/douyin.mjs')
  const { universalProbe }=await import('../lib/probe.mjs')
  const sources=sourceGateway({revision:()=>signal,lifetime:signal}), owner=participant().session
  const x='a'.repeat(24), d='1'.repeat(19), dy='https://www.douyin.com/video/'+d, xhs='https://www.xiaohongshu.com/explore/'+x
  let hits=0, html, pages=0
  const opts={ pinOriginal:async()=>{ hits++;return 1 } }
  t.mock.method(globalThis,'fetch',async u=>{
    if (String(u).includes('xiaohongshu.com/discovery/item/')) { pages++;return new Response(html) }
    throw Error('remote calls prohibited')
  })
  const denied={code:'SOURCE_RESTRICTED'}
  for (const change of [v=>v.is_preview=true,v=>v.status={is_private:true},v=>v.video.play_addr.is_drm=true,
    v=>v.video.is_restricted=1,v=>v.video.bit_rate=[{is_unavailable:true}],v=>v.images=[{isPreview:true,url_list:[url]}]]) {
    const item={aweme_id:d,video:{width:1920,height:1080,play_addr:{url_list:[url]}}}
    const info=await douyinCandidates(item,d,{pinOriginal:async()=>1})
    change(item)
    await assert.rejects(douyinCandidates(item,d,opts),denied)
    assert.equal(sources.offer({info},dy,owner,signal),undefined)
    assert.throws(()=>createDownloadPlan(info,{}),denied)
  }
  for (const change of [n=>n.video.media.stream.h264[0].isDrm=true,n=>n.video.isPreview=true,n=>n.isPrivate=true,
    n=>n.video.consumer={isRestricted:true},n=>n.canRead=false,n=>n.imageList=[{has_drm:true}]]) {
    const note={noteId:x,type:'video',video:{media:{stream:{h264:[{width:192,height:108,masterUrl:url}]}}}}
    const state={noteData:{data:{noteData:note}}}, info=normalize(note,x,state)
    change(note)
    assert.throws(()=>normalize(note,x,state),denied)
    assert.equal(sources.offer({info},xhs,owner,signal),undefined)
    assert.throws(()=>createDownloadPlan(info,{}),denied)
  }
  assert.equal(hits,0)
  for (const row of [{isPreview:true},{is_drm:true},{error:'denied'}]) {
    html='<script>window.__INITIAL_STATE__='+JSON.stringify({noteData:{data:{noteData:{noteId:x,type:'video'},...row}}})+'</script>'
    const p=await universalProbe(xhs+'?xsec_token=fixture',signal,{prepareProbe:async()=>({})})
    assert.equal(p.ok,false);assert.match(p.message,/受限/)
  }
  assert.equal(pages,3);assert.equal(globalThis.fetch.mock.callCount(),3)
})

test('XHS nested access: refuse detail rows on mobile/desktop, including cached save/offer; do not manufacture another CDN', async t => {
  const { normalize } = await import('../lib/engines/xhs.mjs')
  const { universalProbe } = await import('../lib/probe.mjs')
  const sources = sourceGateway({ revision:()=>signal, lifetime:signal }), owner = participant().session
  const id = 'a'.repeat(24), link = 'https://www.xiaohongshu.com/explore/'+id
  const full = 'https://sns-webpic-qc.xhscdn.com/1040fixture00000005!nd_dft_wgth_webp_3'
  const row = { imageScene:'WB_DFT', url:full }, preview = { imageScene:'WB_PRV', isPreview:true, url:full+'-preview' }
  const photo = { fileId:'1040fixture00000005', urlDefault:full, infoList:[preview,row] }
  const note = { noteId:id, type:'normal', imageList:[photo] }, state = { noteData:{ data:{noteData:note} } }
  const info = normalize(note,id,state), denied = { code:'SOURCE_RESTRICTED' }
  row.isRestricted = true
  assert.throws(()=>normalize(note,id,state),denied)
  assert.throws(()=>normalize(note,id,null),denied)
  assert.throws(()=>createDownloadPlan(info),denied)
  assert.equal(sources.offer({info},link,owner,signal), undefined)
  t.mock.method(globalThis,'fetch',async u=>{
    assert.ok(String(u).includes('xiaohongshu.com/discovery/item/'))
    return new Response('<script>window.__INITIAL_STATE__='+JSON.stringify(state)+'</script>')
  })
  const p = await universalProbe(link+'?xsec_token=fixture',signal,{prepareProbe:async()=>({})})
  assert.ok(!p.ok && /受限/.test(p.message) && !JSON.stringify(p).includes(full))
  assert.equal(globalThis.fetch.mock.callCount(),1)
  row.isRestricted = false
  assert.equal(createDownloadPlan(info).artwork.images[0].url,full)
  delete photo.urlDefault; photo.infoList = [preview]
  assert.throws(()=>normalize(note,id,state),{code:'QUALITY_UNVERIFIED'})
})

test('XHS nested access: independent video cover aliases cannot put a restricted image back into preview or save', async () => {
  const { normalize } = await import('../lib/engines/xhs.mjs')
  const id='a'.repeat(24), image='https://sns-img-qc.xhscdn.com/1040fixture00000005', main='https://sns-video-bd.xhscdn.com/video.mp4'
  const note={noteId:id,type:'video',cover:{urlDefault:image,infoList:[{imageScene:'WB_DFT',url:image,isTrial:true}]},
    imageList:[{urlDefault:image}],video:{media:{stream:{h264:[{masterUrl:main,width:160,height:96}]}}}}
  const requests=[]
  const fetchImpl=async target=>{
    requests.push(target)
    return new Response(null,{headers:{'content-type':'video/mp4','content-length':'100',etag:'"data"'}})
  }
  const plan=await planXhs('',{fetchImpl,signal},{id,note})
  assert.deepEqual(requests,[main])
  assert.ok(!plan.cover && plan.missing.includes('cover:restricted'))
  const info=normalize(note,id,{noteData:{data:{noteData:note}}})
  assert.ok(!info.cover && !info.covers.length && createDownloadPlan(info).video)
  assert.throws(()=>createDownloadPlan(info,{cover:true}))
})

test('Douyin nested access: suppress restricted subtitle, cover, avatar and aliases before I/O; preserve sibling indices', async () => {
  const { planDouyin } = await import('../lib/sources/native.mjs')
  const { douyinCandidates } = await import('../lib/engines/douyin.mjs')
  const id='1'.repeat(19), base='https://v3.douyinvod.com/', videoUrl=base+'main.mp4', cover=base+'private.jpg', sub=base+'private.vtt'
  const row = { url:sub, language_code:'zh', format:'vtt', is_restricted:true }
  const item = { aweme_id:id, author:{avatar_thumb:{url_list:[base+'avatar.jpg'],is_private:1}},
    video:{ width:160,height:96,play_addr:{uri:'asset',data_size:100,url_list:[videoUrl]},
      video_subtitle_list:[row,{...row,is_restricted:false,url:base+'public.vtt'},{format:'vtt',url_list:[sub]}],
      origin_cover:{url_list:[cover],is_drm:true}, cover:{url_list:[cover]} }, chapter_list:[{timestamp:0,desc:'hidden',is_locked:1}] }
  const requests=[]
  const fetchImpl=async (target,opts)=>{
    requests.push([target, opts.method, opts.credentials, new Headers(opts.headers).has('cookie')])
    if (target === base+'public.vtt') return new Response('WEBVTT\n\n00:00.100 --> 00:00.600\ntext\n')
    return new Response(null,{headers:{'content-type':target===cover?'image/jpeg':'video/mp4','content-length':'100',etag:'"data"'}})
  }
  const plan=await planDouyin('',{signal,fetchImpl},{id,item})
  assert.deepEqual(requests,[[base+'public.vtt','GET','omit',false]])
  assert.equal(plan.items[0].object.bytes,100)
  assert.equal(plan.items[0].object.canResume,false)
  assert.deepEqual(plan.captions.map(c=>c.id),['S2'])
  assert.ok(['S1:restricted','S3:restricted','cover:restricted','chapters:restricted'].every(k=>plan.missing.includes(k)))
  assert.ok(!plan.cover && !JSON.stringify(plan).includes('hidden'))
  const info=await douyinCandidates(item,id,{signal})
  assert.ok(!info.cover && !info.up.face && !info.covers.length)
  assert.throws(()=>createDownloadPlan(info,{cover:true}))
  assert.throws(()=>createDownloadPlan(info,{pick:{avatar:true}}))
  assert.ok(createDownloadPlan(info).video)
})

test('extractor nested access: restricted thumbnail and caption aliases do not enter an observation proof or save', () => {
  const formats = [{ format_id:'1', vcodec:'h264', acodec:'aac', ext:'mp4', width:160, height:96, url }]
  const thumbnail=url+'.jpg', sub=url+'.vtt'
  const raw = { id:'1', formats, thumbnail, thumbnails:[{url:thumbnail,is_restricted:true}],
    subtitles:{zh:[{url:sub,ext:'vtt'}]},automatic_captions:{zh:[{url:sub,ext:'srt',is_preview:true}]} }
  const info=bindDetails({source:'ytdlp',id:'1',webpage,cover:thumbnail,covers:[{id:'cover',url:thumbnail}],videos:buildYtdlpVariants({formats})},raw)
  const proof=extraction(info,webpage)
  assert.ok(!proof.cover && !proof.subs.length && proof.plan.missing.includes('cover:restricted'))
  assert.throws(()=>createDownloadPlan(info,{cover:true}))
})

test('exact save: a reused format number after preview is not a new order; preserve the displayed selection or stop', async t => {
  const access = createMediaAccess(), agent = participant(), who = { agent }
  const video = { format_id:'137', vcodec:'avc1', acodec:'none', width:1920, height:1080, fps:60, ext:'mp4', url }
  const sound = { format_id:'140', acodec:'aac', vcodec:'none', language:'en', format_note:'Original', url:url+'?private' }
  let probes = 0, submits = 0, raw, submitted
  t.mock.timers.enable({ apis:['Date'], now:1000 })
  const reset = () => { raw = { id:'1', formats:[{ ...video }, { ...sound }] } }
  reset()
  const tool = createTool({}, { lifetime:signal, revision:access.revision, probe:async () => {
    ++probes
    const qualities = buildYtdlpVariants(raw)
    return { ok:true, source:'ytdlp', title:'fixture', qualities, info:bindDetails({ id:raw.id, source:'ytdlp', videos:qualities, webpage }, raw) }
  }, download({ info, args }) { ++submits; submitted=createDownloadPlan(info,args); throw new Error('end of offline stub') } })
  const open = () => tool.execute({ action:'probe', url:webpage }, who)
  const save = (variantId, exec=who, extra={}) => tool.execute({ action:'download', url:webpage, variantId, ...extra }, exec)
  const result = await open(), id=JSON.parse(result.qualityJson)[0].id
  assert.ok(result.message.includes('variantId='+id)); assert.equal(id, JSON.parse(result.infoJson).assets.videos[0].id)
  assert.doesNotMatch(JSON.stringify(result), /private|example\.org/)
  for (const mutate of [() => Object.assign(raw.formats[0], { width:1280, height:720, fps:30 }),
    () => { raw.formats[1].language='fr' }, () => { raw.formats[1].format_note='Commentary' },
    () => { raw.id='2' }, () => { delete raw.formats[0].fps }]) {
    reset();mutate()
    assert.match((await save(id)).message, /重新解析/); assert.equal(submits,0)
  }
  reset()
  const before=probes
  for (const args of [[id,{ agent:participant() }],[id,who,{ url:webpage+'?other' }],['137'],['probe:any'],[id,who,{ audioId:id }]]) {
    assert.match((await save(...args)).message, /重新解析/)
  }
  assert.equal(probes,before);assert.equal(submits,0)
  raw.formats[0].url += '?new-signature'
  assert.match((await save(id)).message, /offline stub/)
  assert.equal(submits,1);assert.equal(submitted.video.id,'137');assert.equal(submitted.video.audioId,'140')
  access.invalidate()
  assert.match((await save(id)).message, /重新解析/)
  const fresh = JSON.parse((await open()).qualityJson)[0].id
  t.mock.timers.tick(600001)
  assert.match((await save(fresh)).message, /重新解析/)
  assert.equal(submits,1)
  assert.match((await save(undefined,who,{preset:'highest'})).message, /offline stub/)
  assert.equal(submits,2)
})

test('audio and video selection tokens cannot be mixed between previews, reassigned parts or reordered lists', async () => {
  const access=createMediaAccess(), user={ agent:participant() }
  let cid=12, reverse=false, called=0
  const tool=createTool({}, { lifetime:signal, revision:access.revision, probe:async () => {
    const videos=[{ id:'80', height:1080, fps:60, label:'1080' }]
    const audios=[{ id:'11', label:'original', kbps:256 },{ id:'22', label:'alternate', kbps:128 }]
    if(reverse) audios.reverse()
    return { ok:true, source:'bilibili', title:'preview', qualities:videos, audios, info:{ source:'bilibili', bvid:'b', page:2, cid, videos, audios } }
  }, download({ info,args }) {
    called++; const plan=createDownloadPlan(info,args)
    assert.equal(plan.video.id,'80');assert.equal(plan.audio.id,'22');throw new Error('selection accepted')
  } })
  const open=async () => JSON.parse((await tool.execute({ action:'probe', url:webpage }, user)).infoJson).assets
  const first=await open(), second=await open()
  const order=audio => tool.execute({ action:'download',url:webpage,variantId:first.videos[0].id,audioId:audio.audios[1].id },user)
  assert.match((await order(second)).message,/重新解析/)
  cid=13;assert.match((await order(first)).message,/重新解析/)
  cid=12;reverse=true;assert.match((await order(first)).message,/重新解析/)
  assert.equal(called,0);reverse=false
  assert.match((await order(first)).message,/selection accepted/);assert.equal(called,1)
})

test('native private measurements survive projection, exact save and precommit; no retry on mismatch', options, async t => {
  const { decorate }=await import('../lib/engines/acquire.mjs')
  const { exactPreviews }=await import('../lib/protocol.mjs')
  const { captureMeasurement, probeStreamMeta, forwardMeasurement }=await import('../lib/engines/media-meta.mjs')
  const { downloadStream }=await import('../lib/engines/native-transfer.mjs')
  const { checkMeasurement }=await import('../lib/engines/media-meta.mjs')
  const { readdir }=await import('node:fs/promises')
  const bytes=await clip('measured'), f=join(root,'measured.mp4')
  const buffer=await probeStreamMeta('ffprobe',f)
  assert.equal(buffer.width,160);assert.equal(buffer.height,96)
  const project=m=>{
    const field={ id:'xhs:origin', width:160, height:96, fps:30, codec:'mpeg4', url, ...forwardMeasurement(m) }
    const info=decorate({noteId:'fixture',videos:[field]},'xhs')
    return {ok:true,title:'test',source:'xhs',info,qualities:info.assets.videos}
  }
  const rule=exactPreviews(new AbortController().signal), a=project(buffer)
  const shown=rule.issue(a, 'local',signal)
  const variantId=JSON.parse(shown.qualityJson)[0].id
  assert.doesNotMatch(JSON.stringify(shown),/ffprobe|example\.org/)
  const accept=rule.order({variantId},'local',signal)
  const plan=createDownloadPlan(a.info,accept(a))
  const raw={width:160,height:96,codec_name:'mpeg4',pix_fmt:'yuv420p',avg_frame_rate:'30/1',r_frame_rate:'30/1'}
  for(const patch of [{avg_frame_rate:'30001/1000'},{height:86},{width:148},{codec_name:'h264'},{pix_fmt:'yuv420p10le'}]) {
    const alt=project(captureMeasurement('ffprobe',{...raw,...patch}))
    assert.throws(()=>accept(alt),/重新解析/)
    await assert.rejects(checkMeasurement(createDownloadPlan(alt.info,{}).video, f, signal),{code:'SOURCE_MISMATCH'})
  }
  const target=await mkdtemp(join(root,'atomic-')), file=join(target,'sample.mp4')
  let calls=0, body=bytes
  t.mock.method(globalThis,'fetch',async()=>{calls++;return new Response(body)})
  const save=()=>downloadStream([url,url+'?b'],file,{},null,signal,'follow',tmp=>checkMeasurement(plan.video,tmp,signal))
  await save();assert.equal(calls,1)
  body=Buffer.from('not a video')
  await assert.rejects(save(),{code:'SOURCE_MISMATCH'});assert.equal(calls,2)
  assert.deepEqual(await readdir(target),['sample.mp4']);assert.equal(sha(await readFile(file)),sha(bytes))
})

test('a pinned extractor rendition must agree with decoded cadence, layout and embedded sound before analysis', options, async () => {
  const data = await clip('encoded')
  const snapshot = await stage(data, {})
  assert.equal(snapshot.items[0].main.hash, sha(data))
  assert.equal(snapshot.items[0].analysis.video.decoded, 30)
  for (const fields of [{ fps: 60 }, { fps: 15 }, { bit_depth: 10 }, { vcodec: 'avc1.640028' }, { dynamic_range: 'HDR10' },
    { acodec: 'opus' }, { asr: 44100 }, { audio_channels: 1 }]) {
    const stages = []
    await assert.rejects(stage(data, fields, stages), { code: 'QUALITY_UNVERIFIED', item: 1 })
    assert.ok(stages.includes('INSPECTING') && !stages.includes('ANALYZING'))
  }
  const gaps = await stage(data, { fps: null, bit_depth: null, dynamic_range: null, vcodec: 'unknown', asr: null, audio_channels: null })
  assert.ok(gaps.missing.includes('video:codec-declaration-unverified') && gaps.missing.includes('video:fps-not-declared'))
  assert.equal(gaps.items[0].main.meta.videoCodec, 'mpeg4')
})

test('an XHS variant, not an unavailable original, owns its nominal cadence', async () => {
  const id = 'fedcba9876543210fedcba98', masterUrl = 'https://sns-video-bd.xhscdn.com/test.mp4'
  const rows = [30,60].map(fps => ({ height: 96, width: 160, masterUrl: masterUrl + '?fps=' + fps, fps }))
  const note = { noteId: id, type: 'video', video: { media: { stream: { h264: rows } } } }
  const fetchImpl = async () => new Response(null, { headers: { 'content-type':'video/mp4', 'content-length':'100', etag:'"sample"' } })
  const p = await planXhs('', { fetchImpl, signal }, { id, note })
  assert.equal(p.items[0].expected.fps, 60)
})

test('before image delivery disclose the host-added copy path; do not claim that a text-only page sends it', options, async t => {
  const h = await harness()
  t.after(h.stop)
  const source = await manifest('prompt', { items: [{ kind:'video', ...await original('prompt', 'v.mp4', await clip('prompt-test')) }] })
  const id = await h.ready(source)
  await h.page(id, { fields: ['catalog'] })
  assert.doesNotMatch(h.approvals.at(-1), /附件副本/)
  await h.page(id, { at: [0.4], clean: true })
  assert.match(h.approvals.at(-1), /占位文字.*附件副本.*绝对路径.*用户名/)
  assert.ok(!h.approvals.at(-1).includes(root))
  assert.ok((await h.call({ action:'release', id })).ok)
})

import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'vlens-source7-'))
Object.assign(process.env, { DSH_HOME: root, VLENS_WORK_DIR: join(root, 'work'), VLENS_NO_AUTOPRUNE: '1' })
after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
const { bindDetails, edition } = await import('../lib/sources/manifest.mjs')
const { createDownloadPlan: save } = await import('../lib/download-plan.mjs')
const { buildYtdlpVariants, selectionKey, verifySelection } = await import('../lib/engines/quality.mjs')
const { decorate, nativeProbe } = await import('../lib/engines/acquire.mjs')
const { downloadStream } = await import('../lib/engines/native-transfer.mjs')
const { normalize } = await import('../lib/engines/xhs.mjs')
const bili = await import('../lib/engines/bili.mjs')
const yt = await import('../lib/engines/ytdlp-transfer.mjs')
const { planBili } = await import('../lib/sources/bili.mjs')
const { planXhs } = await import('../lib/sources/native.mjs')
const { extraction, planExtraction } = await import('../lib/sources/extracted.mjs')
const { pin, publicHost } = await import('../lib/sources/transport.mjs')
const signal = new AbortController().signal
const bvid = 'BV' + '3'.repeat(10), url = `https://www.bilibili.com/video/${bvid}`, part = url + '?p=2'
const cdn = name => `https://fixture.bilivideo.com/upgcxcode/01/01/22/${name}`
const ok = data => Response.json({ code: 0, data })
const mime = (type = 'video/mp4', tag = 'one') => ({ 'content-length': '3', 'content-type': type, etag: `"${tag}"` })
test('source bytes: backup chains preserve exact counts independent of order and do not infer by path', async () => {
  const { bindLengths } = await import('../lib/sources/manifest.mjs')
  for (const field of ['size','bytes']) for (const reverse of [false,true]) {
    const a = {url:cdn('a'), backups:[cdn('b')]}, b = {url:cdn('b'),backups:[cdn('c')]}
    const c = {url:cdn('c')+'?q=1',[field]:9}, d = {url:cdn('c')+'?q=2'}
    b.backups = [c.url]
    const rows = [a,b,c,d]
    if (reverse) rows.reverse()
    bindLengths(rows,field)
    assert.deepEqual([a,b,c,d].map(row=>row[field]),[9,9,9,undefined])
    a[field] = 6
    assert.throws(()=>bindLengths(rows,field),/字节/)
  }
})

test('source bytes: rewriting a ratio cannot alter a nested parameter or create duplicate keys', async () => {
  const { withPlayRatio } = await import('../lib/engines/douyin.mjs')
  const url = 'https://aweme.snssdk.com/aweme/v1/play/?a=s?ratio=720p&b=s%20c'
  assert.equal(withPlayRatio(url+'&%72atio=1080p','default'),url+'&ratio=default')
  assert.throws(()=>withPlayRatio(url+'&%72atio=default&ratio=1080p','default'), {code:'SOURCE_MISMATCH'})
})

function fixture(t) {
  const view = { bvid, aid: 3, cid: 11, videos: 2, pages: [1, 2].map(page => ({ cid: page * 11, page, duration: 3 })),
    pic: 'https://i0.hdslb.com/art', title: 'UGC' }
  const dash = { duration: 3, video: [
    { id: 80, codecid: 7, width: 1920, height: 1080, frameRate: 60, baseUrl: cdn('v1') },
    { id: 120, codecid: 12, width: 3840, height: 2160, frame_rate: '30000/1001', base_url: cdn('v2') },
  ], audio: [{ id: 30280, codecs: 'mp4a.40.2', bandwidth: 192000, baseUrl: cdn('a1') }],
  flac: { display: true, audio: { id: 30251, codecs: 'fLaC', bandwidth: 950000, base_url: cdn('a2') } } }
  const play = { cid: 22, timelength: 3000, accept_quality: [80, 120], dash }
  const nav = { isLogin: true, vipStatus: 1, wbi_img: { img_url: 'a'.repeat(32), sub_url: 'b'.repeat(32) } }
  const f = { nav, view, play, dash, calls: [], coverTag: 'art1' }
  const fetchImpl = async (input, { method = 'GET', headers }) => {
    const { pathname, hostname, searchParams } = new URL(input)
    const path = pathname.split('/').at(-1)
    f.calls.push({ method, hostname, path, searchParams, headers: new Headers(headers) })
    if (hostname === 'b23.tv') return Response.redirect(f.short || url)
    if (hostname === 'api.bilibili.com') {
      switch (path) {
        case 'view': return ok(view)
        case 'nav': return ok(nav)
        case 'v2': return ok({ cid: 22 })
        case 'playurl': return f.reply?.() ?? ok(play)
      }
    }
    assert.ok(['v1','v2','a1','a2','art'].includes(path))
    if (method === 'GET') return f.body()
    assert.equal(method, 'HEAD')
    return new Response(null, { headers: path === 'art' ? mime('image/png', f.coverTag) :
      path.startsWith('a') ? mime('audio/mp4') : f.head ?? mime() })
  }
  bili.setCookie('')
  t.mock.method(globalThis, 'fetch', fetchImpl)
  t.after(() => bili.setCookie(''))
  f.observe = () => planBili(part, { signal, fetchImpl })
  return f
}

test('save and observation: the DASH group itself may deny the entire selection', async t => {
  const f = fixture(t)
  Object.assign(f.nav, { isLogin:false, vipStatus:0 })
  f.dash.need_login = 1
  for (const go of [f.observe, () => nativeProbe(part)]) await assert.rejects(go(), { code:'SOURCE_RESTRICTED' })
  assert.ok(!f.calls.some(r => r.method === 'HEAD' || r.hostname !== 'api.bilibili.com'))
})

test('save: invalid P, conflicting short link, listing mismatch and changed CID stop before fallback', async t => {
  const f = fixture(t)
  for (const query of ['p=99','p=1.5','p=0','p=+2','p=2&p=2','p=2&cid=11','p=2&%70=1']) {
    await assert.rejects(nativeProbe(`${url}?${query}`), { code: 'SOURCE_MISMATCH' })
  }
  assert.equal(f.calls.some(r => r.path === 'playurl'), false)
  f.short = url + '?p=1'
  await assert.rejects(nativeProbe('https://b23.tv/t?p=2'), { code: 'SOURCE_MISMATCH' })
  f.short = url
  assert.equal((await nativeProbe('https://b23.tv/t?p=2')).cid, 22)
  for (const change of [() => { f.play.cid = 11 }, () => { f.play.cid = 22; f.dash.video[0].baseUrl += '?cid=11' },
    () => { f.dash.video[0].baseUrl = cdn('v1'); f.view.pages[1].cid = 11 },
    () => { f.view.pages[1].cid = 22; f.view.bvid = 'BV' + '1'.repeat(10) }]) {
    change()
    await assert.rejects(nativeProbe(part), { code: 'SOURCE_MISMATCH' })
  }
})

test('same P: both consumers use the full DASH list, same original audio, mixed wire spellings; no cross-role substitution', async t => {
  const f = fixture(t)
  for (const original of [false, true]) {
    if (original) f.dash.audio[0].role = 'original'
    const info = await nativeProbe(part), selected = save(info), observed = await f.observe()
    assert.equal(selected.manifest.locator, edition(observed, 'observe').locator)
    assert.deepEqual([selected.video.url, selected.audio.url], [cdn('v2'), cdn(original ? 'a1' : 'a2')])
    assert.deepEqual(f.calls.filter(r => r.method === 'HEAD').slice(-3).map(r => r.path), ['v2', original ? 'a1' : 'a2', 'art'])
    assert.equal(save(info, { audioId: '30280' }).audio.url, cdn('a1'))
  }
  assert.ok(f.calls.filter(r => r.path === 'playurl').every(r => r.searchParams.get('cid') === '22'))
  f.dash.video[1].baseUrl = cdn('v1')
  await assert.rejects(nativeProbe(part), { code: 'SOURCE_MISMATCH' })
  await assert.rejects(f.observe(), { code: 'SOURCE_MISMATCH' })
})

test('save: part-specific failure, denied CDN and missing advertised edition cannot switch source', async t => {
  const f = fixture(t)
  f.reply = () => ok({ cid:22 })
  await assert.rejects(nativeProbe(part), { code:'MISSING_REQUIRED' })
  f.reply = () => new Response(null, { status:403 })
  await assert.rejects(nativeProbe(part), { code:'SOURCE_RESTRICTED' })
  f.reply = undefined
  f.play.accept_quality.push(125)
  await assert.rejects(nativeProbe(part), { code:'QUALITY_UNVERIFIED' })
  assert.ok(!f.calls.some(c => c.hostname !== 'api.bilibili.com'))
  let count = 0
  t.mock.method(globalThis, 'fetch', async () => { count++; return new Response(null, { status:403 }) })
  await assert.rejects(downloadStream([cdn('v1'),cdn('backup')], join(root, 'denied'), {}, null, signal), /403/)
  assert.equal(count, 1)
})

test('save: part revision changes the receipt, duplicate audio IDs require a precise choice', async t => {
  const f = fixture(t)
  f.dash.audio[0].role = 'original'
  f.dash.audio.push({ ...f.dash.audio[0], role:'commentary', baseUrl:cdn('alt') })
  const p = await nativeProbe(part), first = save(p)
  assert.equal(first.audio.url, cdn('a1'))
  assert.throws(() => save(p, { audioId:'30280' }), /音轨/)
  const alt = p.assets.audios.find(t => t.url === cdn('alt'))
  assert.equal(save(p, { audioId:alt.id }).audio.url, cdn('alt'))
  assert.equal(save(p, { audioId:'30251' }).audio.codec, 'FLAC')
  assert.notEqual(first.manifest.version, save({ ...p, cid:33 }).manifest.version)
})

test('unknown Bili login state is not proof of a restriction or expired account', async t => {
  const f = fixture(t)
  for (const value of [undefined, null, 0, 'false']) {
    f.nav.isLogin = value
    for (const biliCookie of ['SESSDATA=fixture','']) {
      bili.setCookie(biliCookie)
      const observe = () => planBili(part, { signal, config:{ biliCookie } })
      for (const go of [observe, () => nativeProbe(part)]) {
        await assert.rejects(go(), { code:'SOURCE_UNAVAILABLE', message:/作品清单.*无法确认登录状态/ })
      }
    }
  }
  f.nav.isLogin = false
  const config = { biliCookie:'SESSDATA=fixture' }
  bili.setCookie(config.biliCookie)
  for (const go of [() => planBili(part, { signal, config }), () => nativeProbe(part)]) {
    await assert.rejects(go(), { code:'SOURCE_RESTRICTED', message:/作品清单.*未登录/ })
  }
  assert.ok(f.calls.every(r => ['view', 'nav'].includes(r.path)))
})

test('Bili: the account must stay the same, anonymous visitor cookies are not login evidence', async t => {
  const f = fixture(t)
  f.nav.isLogin = false
  bili.setCookie('visitor=fixture')
  assert.equal((await nativeProbe(part)).cid, 22)
  bili.setCookie('SESSDATA=fixture')
  await assert.rejects(nativeProbe(part), { code:'SOURCE_RESTRICTED' })
  bili.setCookie('')
  f.nav.isLogin = true
  f.dash.audio = []
  delete f.dash.flac
  await assert.rejects(nativeProbe(part), { code:'MISSING_REQUIRED' })
  f.dash.has_audio = false
  assert.equal(save(await nativeProbe(part)).video.merge, false)
  f.play.page = 1
  await assert.rejects(nativeProbe(part), { code:'SOURCE_MISMATCH' })
  await assert.rejects(f.observe(), { code:'SOURCE_MISMATCH' })
})

test('Bili: approval version includes cover validator and missing reasons; approval alone never gets a media byte', async t => {
  const f = fixture(t), first = await f.observe()
  f.coverTag = 'art2'
  const changed = await f.observe(), stamp = p => edition(p, 'observe').version
  assert.notEqual(stamp(first), stamp(changed))
  assert.notEqual(stamp(first), stamp({ ...first, missing: ['captions:failed'] }))
  assert.equal(stamp(first), stamp({ ...first, missing: first.missing.toReversed() }))
  assert.equal(f.calls.some(r => r.method === 'GET' && r.hostname !== 'api.bilibili.com'), false)
  f.head = { etag: '"one"', 'content-type':'video/mp4' }
  await assert.rejects(f.observe(), { code: 'INTEGRITY_FAILED' })
  assert.equal(f.calls.at(-1).method, 'HEAD')
})

test('Bili: only after approval accept an exact full 206 from the pinned resource', async t => {
  const f = fixture(t), resource = (await f.observe()).items[0].object
  const range = { ...mime(), 'content-range': 'bytes 0-2/3' }
  f.body = () => new Response('123', { status: 206, headers: range })
  const whole = await resource.open(signal)
  assert.equal(whole.status, 200)
  assert.equal(whole.headers.has('content-range'), false)
  assert.equal(await whole.text(), '123')
  assert.equal(f.calls.at(-1).headers.get('if-match'), '"one"')
  for (const replace of [{ etag:'"two"' }, { 'content-type':'audio/mp4' }, { 'content-range':'bytes 0-2/4' },
    { 'content-type':'multipart/byteranges' }, { 'transfer-encoding':'chunked' }, { 'content-encoding':'gzip' }]) {
    f.body = () => new Response('123', { status: 206, headers: { ...range, ...replace } })
    await assert.rejects(resource.open(signal), { code: 'INTEGRITY_FAILED' })
  }
  for (const body of ['12','1234']) {
    f.body = () => new Response(body, { status: 206, headers: range })
    await assert.rejects(async () => (await resource.open(signal)).arrayBuffer(), { code: 'INTEGRITY_FAILED' })
  }
})

test('XHS: frame rates and dimensions distinguish colliding legacy IDs independent of order', async () => {
  const id = 'e'.repeat(24), site = 'https://sns-video-bd.xhscdn.com/'
  const rows = [30,60].map(fps => ({ width:1080, height:1920, fps, masterUrl: site + fps }))
  const note = { noteId: id, type:'video', video:{ media:{ stream:{ h264:rows } } } }
  const calls = [], fetchImpl = async input => { calls.push(input); return new Response(null, { headers: mime() }) }
  let ids
  for (let i = 0; i < 2; i++) {
    const info = decorate(normalize(note, id), 'xhs'), selected = save(info)
    assert.equal(selected.video.url, site + '60')
    const seen = info.assets.videos.map(v => v.id)
    assert.equal(new Set(seen).size, 2)
    if (ids) assert.deepEqual(seen, ids)
    ids = seen
    assert.throws(() => save(info, { variantId:'xhs:1080:h264:0' }), /variantId/)
    assert.equal(save(info, { variantId:ids[1] }).video.url, site + '30')
    const observed = await planXhs('', { signal, fetchImpl }, { id, note })
    assert.equal(observed.items[0].id, selected.video.id)
    assert.equal(calls.at(-1), selected.video.url)
    rows.reverse()
  }
  rows.pop()
  assert.throws(() => save(decorate(normalize(note, id), 'xhs'), { variantId:ids[0] }), /variantId/)
})

const web = 'https://example.org/post', file = 'https://cdn.example.org/'
const video = (format_id, fps, more = {}) => ({ format_id, width:1920, height:1080, vcodec:'avc1.640032', fps,
  acodec:'none', ext:'mp4', url:file + format_id, ...more })
const audio = (format_id, format_note, abr, language = 'en') => ({ format_id, format_note, language, abr, ext:'m4a',
  url:file + format_id, vcodec:'none', acodec:'mp4a' })
function candidate(formats, extra = {}) {
  const raw = { id:'post-1', formats, ...extra }
  return bindDetails(decorate({ source:'ytdlp', webpage:web, id:raw.id, videos:buildYtdlpVariants(raw),
    cover:raw.thumbnail }, 'ytdlp'), raw)
}
test('yt-dlp: compare full rows before presentation; never fallback from an unsupported winner', () => {
  const formats = [video('30',30), video('60',60,{ acodec:'aac' }), audio('a1','',128)]
  for (const list of [formats, formats.toReversed()]) {
    const info = candidate(list)
    assert.equal(save(info).video.id, '60')
    assert.equal(extraction(info, web).track.id, '60')
    assert.equal(save(info, { variantId:'30' }).video.merge, true)
  }
  formats[1].protocol = 'm3u8'
  assert.throws(() => extraction(candidate(formats), web), { code:'SOURCE_UNSUPPORTED' })
  const hdr = video('hdr',60,{ acodec:'aac', dynamic_range:'HDR10', vcodec:'hev1', vbr:4000 })
  const sdr = video('sdr',60,{ acodec:'aac', dynamic_range:'SDR', vbr:8000 })
  assert.equal(extraction(candidate([hdr,sdr]), web).track.id, 'hdr')
  const incomplete = candidate([video('high',60),video('low',30,{width:1280,height:720,acodec:'aac'})])
  assert.throws(() => extraction(incomplete, web), { code:'MISSING_REQUIRED' })
  assert.throws(() => save(incomplete), { code:'MISSING_REQUIRED' })
  assert.equal(save(incomplete, { variantId:'low' }).video.id, 'low')
})

test('yt-dlp: freeze the exact original by ID on both paths; no private soundtrack IDs in receipts', () => {
  const original = audio('private-voice', 'English (original)',128), commentary = audio('comment','Commentary',320)
  for (const list of [[original,commentary],[commentary,original],[audio('d','dubbed',320,'de'), original]]) {
    const info = candidate([video('137',60), ...list]), plan = save(info)
    assert.equal(extraction(info, web).track.audioId, original.format_id)
    assert.equal(plan.video.audioId, original.format_id)
    assert.ok(Object.isFrozen(plan.video))
    assert.doesNotMatch(JSON.stringify(plan.manifest), /private-voice|https:/)
    assert.equal(yt.formatArgs(plan.video, false)[1], 'bv[format_id="137"]+ba[format_id="private-voice"]')
    const audioOnly = save(info, { mode:'audio' })
    assert.equal(yt.formatArgs(null, true, audioOnly.soundTrack)[1], 'ba[format_id="private-voice"]')
    assert.doesNotMatch(JSON.stringify(audioOnly.manifest), /private-voice/)
  }
  const ambiguous = candidate([video('v',30), audio('e','',200,'en'),audio('f','',100,'fr')])
  assert.throws(() => extraction(ambiguous, web), { code:'AMBIGUOUS_ITEM' })
  assert.throws(() => save(ambiguous), /音轨/)
})

test('yt-dlp: embedded role, exact type, access flags and selected audio identity survive reordering', () => {
  const original = video('z-main',60,{ acodec:'aac', language:'en', format_note:'(original)' })
  const dub = video('a-dub',60,{ acodec:'aac', language:'de', format_note:'dubbed' })
  for (const list of [[original,dub],[dub,original]]) {
    const info = candidate(list)
    assert.equal(save(info).video.id, 'z-main')
    assert.equal(extraction(info, web).track.id, 'z-main')
    const out = save(info, { mode:'audio' })
    assert.equal(yt.formatArgs(null, true, out.soundTrack)[1], 'b[format_id="z-main"][acodec!=none][vcodec!=none]')
  }
  for (const list of [[dub], [video('v',30), audio('d','not original',128)],
    [video('v',30), {...audio('a','original',128), has_drm:true}], [video('v',30), {...audio('a','original',128), is_preview:true}],
    [video('v',30), audio('a','original',128), audio('a','commentary',196)]]) {
    assert.throws(() => extraction(candidate(list), web))
    assert.throws(() => save(candidate(list)))
  }
})

test('yt-dlp: selector syntax collisions are literal; do not accept new expressions', () => {
  for (const id of ['b','mp4','best','bv','worst','all','b.2','webm','mergeall']) {
    const plan = save(candidate([video(id,60,{ acodec:'aac' })]))
    assert.equal(yt.formatArgs(plan.video, false)[1], `b[format_id="${id}"][acodec!=none][vcodec!=none]`)
  }
  for (const id of ['v+other','v/other','v,other','v*','v]','v"','-f','x\n']) {
    assert.throws(() => yt.formatArgs({ id, merge:false }, false), /画质 ID/)
  }
})

test('yt-dlp: re-extraction must match the work ID and the observed type, not only a reusable format ID', () => {
  const id = 'post-2', info = candidate([video('137',60),audio('voice','original',128)], { id })
  const plan = save(info), mp3 = save(info, { mode:'audio' })
  for (const args of [yt.formatArgs(plan.video, false), yt.formatArgs(null, true, mp3.soundTrack)]) {
    assert.equal(args[args.indexOf('--match-filters') + 1], `id = "${id}"`)
  }
  const silent = save(candidate([video('137',30)])), embedded = save(candidate([video('137',30,{ acodec:'aac' })]))
  assert.equal(yt.formatArgs(silent.video, false)[1], 'bv[format_id="137"]')
  assert.equal(yt.formatArgs(embedded.video, false)[1], 'b[format_id="137"][acodec!=none][vcodec!=none]')
  const quoted = save(candidate([video('137',30)], {id:'test" & id = "other'}))
  assert.equal(yt.formatArgs(quoted.video, false).at(-1), 'id = "test\\" \\& id = \\"other"')
  assert.throws(() => save(candidate([video('137',60)], {id:'https://example.org/sub?token=private'})), /作品/)
})

test('yt-dlp: check the selected rows, not just a combined label, probe order or expiring URL', () => {
  const v = video('137',59.94,{container:'mp4_dash',bit_depth:10,dynamic_range:'HDR10'})
  const a = { ...audio('voice','original private-note',128), is_original:true, audio_role:'main', audio_channels:2, asr:48000 }
  const plan = save(candidate([v,a])), frozen = plan.video[selectionKey], work = { id:'post-1' }
  const proof = () => structuredClone([{...work,format_id:'137+voice'}, [v,a], [a,v]])
  const check = (records, top = work) => {
    try { return verifySelection(frozen, top, records) } catch { return false }
  }
  assert.equal(check(proof()), true)
  assert.equal(check(proof(), {...work,is_preview:true}), false)
  assert.equal(check(proof(), {...work,is_restricted:true}), false)
  assert.equal(check(proof(), {id:'other'}), false)
  const updated = proof()
  updated[1][0].url = file + 'rotated'
  assert.equal(check(updated), true)
  for (const [i, fields] of [[0,{ width:1919, height:720, fps:60, vcodec:'av01', ext:'webm', container:'mp4', bit_depth:8,
    dynamic_range:'SDR', has_drm:true }], [1,{ language:'de', is_original:false, format_note:'commentary', audio_role:'dubbed',
    acodec:'opus', asr:24000, audio_channels:1, is_dubbed:true, audio_description:true, is_preview:true, is_restricted:true }]]) {
    for (const [key, value] of Object.entries(fields)) {
      const changed = proof()
      changed[1][i][key] = value
      assert.equal(check(changed), false, `selected ${key}`)
      if (key in [v,a][i]) {
        delete changed[1][i][key]
        assert.equal(check(changed), false, `missing ${key}`)
      }
    }
  }
  for (const mutate of [p=>p[1].reverse(), p=>p[1].pop(), p=>p[2].push(a), p=>p[2].pop(),
    p=>p[2].push(audio('alt','original',128,'de')), p=>{ p[2][0].language = 'fr' }]) {
    const changed = proof()
    mutate(changed)
    assert.equal(check(changed), false)
  }
  assert.doesNotMatch(JSON.stringify(plan), /private-note|cdn\.example/)
  assert.ok(Object.isFrozen(frozen.tracks[0]))
  v.fps = 30
  assert.equal(check(proof()), false)
  assert.notEqual(plan.manifest.version, save(candidate([v,a])).manifest.version)
})

test('yt-dlp: a flat selected output inherits the work language, but the catalog may not lose it', () => {
  const row = video('137',60,{acodec:'aac'})
  const work = { id:'post-1', language:'en' }
  const plan = save(candidate([row], {...work, ...row}))
  const expected = plan.video[selectionKey]
  assert.equal(verifySelection(expected, work, [{...work, ...row}, [], [row]]), true)
  assert.equal(verifySelection(expected, work, [{...work, ...row, language:'de'}, [], [row]]), false)
  assert.equal(verifySelection(expected, work, [{id:work.id, ...row}, [], [row]]), false)
  const declared = save(candidate([{...row, language:'en'}], {...work, ...row})).video[selectionKey]
  assert.equal(verifySelection(declared, work, [{...work, ...row}, [], [row]]), false)
})

test('yt-dlp: a staged file cannot stand in for missing, malformed, duplicated or late selection evidence', async t => {
  const row = video('137',60,{acodec:'aac'}), plan = save(candidate([row]))
  const dir = await mkdtemp(join(root,'proof-')), target = join(dir,'old.mp4')
  await writeFile(target, 'original')
  for (const type of ['missing','malformed','duplicate','late','stderr','contradiction']) {
    const item = { parts:[{}] }
    await assert.rejects(yt.transferYtdlp({ dir, url:web, video:plan.video, item, signal:t.signal,
      kill:child => child.kill('SIGKILL'), base:[], invoke(_, args) {
        const prefix = args.find(s => s.startsWith('after_filter:')).split('%(')[0].slice('after_filter:'.length)
        const work = {id:'post-1'}, output = join(args[args.indexOf('-P')+1], 'old.mp4')
        const fileLine = 'VLENS_FILE ' + JSON.stringify(output)
        const w = prefix + JSON.stringify(work), s = prefix + JSON.stringify([{ ...work,...row },[],[row]])
        const records = { missing:[], malformed:[w,prefix+'{private-note'], duplicate:[w,s,s], late:[fileLine,w,s],
          stderr:[], contradiction:[w,s,fileLine,prefix+'{}'] }[type]
        return { cmd:process.execPath, args:['-e',
          'const f=JSON.parse(process.env.FAKE);require("node:fs").writeFileSync(f.output,"new");for(const x of f.err) console.error(x);for(const x of f.out) console.log(x)',
        ], env:{ ...process.env, FAKE:JSON.stringify({ output, out:[...records,fileLine], err:type === 'stderr' ? [w,s] : [] }) } }
      } }), err => /无法确认所选/.test(err.message) && !err.message.includes('private-note'))
    assert.equal(item.file, undefined)
    assert.deepEqual(await readdir(dir), ['old.mp4'])
    assert.equal(await readFile(target, 'utf8'), 'original')
  }
})

// Real vendor parser, sorting, selectors, forceprint and before_dl processors.
// Replace only the extractor input and the actual network / encoding step.
// A marker outside the staging directory proves if the downloader was reached.
const offlineYt = `import json, os, socket, sys
socket.gethostname = lambda: 'offline-fixture'
def local_only(event, args):
    if event.startswith(('socket.', 'urllib.', 'http.client.')):
        raise RuntimeError('offline fixture')
sys.addaudithook(local_only)
import yt_dlp
fixture = json.loads(os.environ['VLENS_OFFLINE_ROWS'])
def extract(self, url, *args, **kwargs):
    return self.process_ie_result(fixture, download=True)
original = yt_dlp.YoutubeDL.pre_process
def stage(self, info, key='pre_process', files_to_move=None):
    result = original(self, info, key, files_to_move)
    if key == 'before_dl':
        with open(os.environ['VLENS_OFFLINE_MARKER'], 'w') as f: f.write('started')
        path = os.environ['VLENS_OFFLINE_OUTPUT']
        with open(path, 'w') as f: f.write('checked')
        self._forceprint('after_move', dict(result[0], filepath=path))
        raise SystemExit(0)
    return result
yt_dlp.YoutubeDL.extract_info = extract
yt_dlp.YoutubeDL.pre_process = stage
`

test('yt-dlp: real second selection rejects same-ID downgrade and voice swap; no old file replaced', {
  skip: process.env.VLENS_TEST_YTDLP !== '1' && 'set VLENS_TEST_YTDLP=1 for the bundled Python parser', timeout:60000,
}, async t => {
  const { resolveYtdlp, ytdlpInvocation, runYtdlp } = await import('../lib/runtime.mjs')
  const python = await resolveYtdlp()
  assert.equal(python.kind, 'module')
  const vendor = fileURLToPath(new URL('../vendor/', import.meta.url))
  const v = video('137',60,{ dynamic_range:'SDR', abr:0 })
  const a = { ...audio('voice','English (original)',128), is_original:true, vbr:0, tbr:128 }
  const av = video('137',60,{ dynamic_range:'SDR', acodec:'aac', language:'en', format_note:'original' })
  const meta = { id:'post-1', title:'local', extractor:'local', extractor_key:'Fixture', webpage_url:web }
  const base = ['--no-plugin-dirs','--no-cache-dir','--no-warnings','--no-check-formats','--ffmpeg-location',root]
  const inherited = {...meta, language:'en', formats:[video('137',60,{acodec:'aac'})]}
  const probe = await runYtdlp({resolved:python,base,invoke(...args) {
    const inv = ytdlpInvocation(...args)
    inv.args.splice(1,2,'-c',offlineYt + 'yt_dlp.main()')
    Object.assign(inv.env, { HOME:root, USERPROFILE:root, PYTHONNOUSERSITE:'1', PYTHONPATH:vendor, VLENS_OFFLINE_ROWS:JSON.stringify(inherited) })
    return inv
  }}, web, ['--dump-single-json','--no-playlist'], 15000, t.signal)
  assert.equal(probe.code, 0)
  const originalProbe = JSON.parse(probe.stdout)
  assert.equal(originalProbe.language, 'en')
  assert.equal(originalProbe.formats[0].language, undefined)
  for (const [name, kind, mode, change, single] of [
    ['same split tracks; rotated media locator', 'module', 'video'],
    ['1080p60 to 720p30', 'module', 'video', rows => Object.assign(rows[0], {width:1280,height:720,fps:30})],
    ['commentary under original ID', 'module', 'video', rows => { rows[1].format_note = 'private-note commentary' }],
    ['preview at the work level', 'module', 'video', (_rows, info) => { info.is_preview = true }],
    ['audio export with changed language', 'module', 'audio', rows => { rows[1].language = 'fr' }],
    ['same audio export', 'module', 'audio'],
    ['same embedded track', 'binary', 'video', null, true],
    ['unchanged inherited work language from actual -J', 'module', 'video', null, 'inherit'],
    ['inherited work language changed', 'binary', 'video', (_rows, info) => { info.language = 'fr' }, 'inherit'],
    ['missing frame rate', 'binary', 'video', rows => { delete rows[0].fps }, true],
    ['original flag removed', 'binary', 'video', rows => { delete rows[1].is_original }],
    ['same split tracks', 'binary', 'video'],
  ]) await t.test(name, async () => {
    const original = single === 'inherit' ? originalProbe.formats : single ? [av] : [v,a]
    const plan = save(candidate(original, single === 'inherit' ? originalProbe : meta), { mode })
    const next = structuredClone(single === 'inherit' ? inherited : { ...meta, formats:original })
    const rows = next.formats
    for (const row of rows) row.url += '?rotated=1'
    change?.(rows, next)
    const dir = await mkdtemp(join(root, 'old-')), name = mode === 'audio' ? 'work.mp3' : 'work.mp4'
    const target = join(dir, name), marker = dir + '.started', item = { parts:[{}] }
    await writeFile(target, 'original')
    const task = yt.transferYtdlp({ signal:t.signal, url:web, dir, item, video:plan.video, soundTrack:plan.soundTrack,
      audioOnly:mode === 'audio', kill:child => child.kill('SIGKILL'),
      resolved:{ ...python, vendor, kind }, base,
      invoke(resolved, args, options) {
        assert.doesNotMatch(JSON.stringify(args), /English|private-note|rotated=|\bcommentary\b/i)
        const inv = ytdlpInvocation(resolved, args, options)
        if (kind === 'binary') inv.args.unshift('-B','-c',offlineYt + 'yt_dlp.main()')
        else if (inv.args[1] === '-m') inv.args.splice(1,2,'-c',offlineYt + 'yt_dlp.main()')
        else inv.args[2] = offlineYt + inv.args[2]
        Object.assign(inv.env, { HOME:root, USERPROFILE:root, PYTHONNOUSERSITE:'1', PYTHONPATH:vendor,
          VLENS_OFFLINE_MARKER:marker, VLENS_OFFLINE_OUTPUT:join(args[args.indexOf('-P')+1], name),
          VLENS_OFFLINE_ROWS:JSON.stringify(next) })
        return inv
      } })
    if (change) {
      await assert.rejects(task, err => /画质|音轨|版本|所选/.test(err.message) && !/private-note|rotated=|https:/.test(err.message))
      assert.equal(item.file, undefined)
      if (kind === 'module') await assert.rejects(readFile(marker), { code:'ENOENT' })
      assert.deepEqual(await readdir(dir), [name])
    } else {
      await task
      const saved = name.replace('work.', 'work (1).')
      assert.equal(item.file, join(dir,saved))
      assert.equal(await readFile(item.file,'utf8'), 'checked')
      assert.deepEqual((await readdir(dir)).sort(), [name,saved].sort())
    }
    assert.equal(await readFile(target, 'utf8'), 'original')
  })
})

test('yt-dlp: only pin covers on already approved hosts and report the other ones as gaps', async () => {
  for (const state of ['ok','outside','restricted']) {
    const thumbnail = state === 'outside' ? 'https://unauthorized.example.org/pic' : file + 'pic'
    const info = candidate([video('v',30,{ acodec:'aac' })], { thumbnail }), proof = extraction(info, web)
    assert.deepEqual(proof.hosts, ['example.org','cdn.example.org'])
    const calls = []
    const planned = await planExtraction(proof, { signal, fetchImpl: async (input, opts) => {
      calls.push([input, opts.method])
      if (input === thumbnail && state === 'restricted') return new Response(null, { status:403 })
      return new Response(null, { headers: mime(input === thumbnail ? 'image/png' : 'video/mp4') })
    } })
    const missing = edition(planned, 'observe').missing.filter(key => key.startsWith('cover:'))
    assert.deepEqual(missing, state === 'ok' ? [] : ['cover:restricted'])
    assert.equal(!!planned.cover, state === 'ok')
    assert.deepEqual(calls, [[file + 'v','HEAD'], ...(state === 'outside' ? [] : [[thumbnail,'HEAD']])])
  }
})

test('length-only HEAD gap: require one same-tag If-Match byte, no redirect, short read, MIME swap or authorization failure', async () => {
  for (const state of ['ok','redirect','weak','changed','mime','empty','long','restricted','encoded']) {
    const calls = [], head = { etag:'"one"', 'content-type':'video/mp4' }
    const fetchImpl = async (url, { method, headers }) => {
      calls.push([url, method, headers.Range, headers['If-Match']])
      if (method === 'HEAD') return new Response(null, { headers: state === 'weak' ? { ...head, etag:'W/"one"' } : head })
      if (!headers.Range) return new Response('123', { headers: mime() })
      if (state === 'restricted') return new Response(null, { status:403 })
      if (state === 'redirect') return Response.redirect(file + 'next')
      const h = { ...head, 'content-range':'bytes 0-0/3', 'content-length':'1' }
      if (state === 'changed') h.etag = '"two"'
      if (state === 'mime') h['content-type'] = 'video/webm'
      if (state === 'encoded') h['content-encoding'] = 'gzip'
      return new Response(state === 'empty' ? '' : state === 'long' ? '12' : '1', { status:206, headers:h })
    }
    const request = pin({ signal, allowed:publicHost, redirect:true, fetchImpl }, file, 'video')
    if (state === 'weak') {
      assert.equal((await request).bytes, 3)
      assert.deepEqual(calls[1], [file,'GET','bytes=0-0',undefined])
    } else if (state !== 'ok') {
      await assert.rejects(request, e => ['INTEGRITY_FAILED','SOURCE_MISMATCH','VERSION_CHANGED','SOURCE_RESTRICTED'].includes(e.code))
      assert.equal(calls.length, 2)
    } else {
      const object = await request
      assert.equal(object.bytes, 3)
      assert.deepEqual(calls, [[file,'HEAD',undefined,undefined],[file,'GET','bytes=0-0','"one"']])
      assert.equal(await (await object.open(signal)).text(), '123')
      assert.deepEqual(calls.at(-1), [file,'GET',undefined,'"one"'])
    }
  }
})

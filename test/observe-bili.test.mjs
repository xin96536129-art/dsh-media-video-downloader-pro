import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'vlens-bili-'))
process.env.DSH_HOME = join(root, 'home')
process.env.VLENS_WORK_DIR = join(root, 'work')
const nativeFetch = globalThis.fetch
globalThis.fetch = async () => { throw new Error('Offline test') }
after(async () => {
  globalThis.fetch = nativeFetch
  await rm(root, { recursive: true, force: true })
})
const { planBili } = await import('../lib/observe/bili.mjs')

const bvid = 'BV' + '1'.repeat(10)
const direct = `https://www.bilibili.com/video/${bvid}/`
const cdn = 'https://fixture.bilivideo.com/'
const sub = '//aisubtitle.hdslb.com/bfs/ai_subtitle/'
const url = path => `${cdn}${path}?sig=fixture-private`
const hd = () => ({ id: 116, width: 1920, height: 1080, frameRate: '60', codecid: 7, bandwidth: 3000000, baseUrl: url('hd') })
const uhd = () => ({ id: 120, width: 3840, height: 2160, frame_rate: '30000/1001', codecid: 12, bandwidth: 2000000, base_url: url('uhd') })
const aac = () => ({ id: 30280, codecs: 'mp4a.40.2', bandwidth: 190000, baseUrl: url('aac') })
const flac = () => ({ id: 30251, codecs: 'fLaC', bandwidth: 900000, base_url: url('flac') })
const json = data => Response.json({ code: 0, data })
function fixtures() {
  const calls = []
  const view = {
    bvid, aid: 11, cid: 21, title: '示例', owner: { name: '作者' }, desc: '简介\n第二行',
    pubdate: 1735689600, pic: 'http://i0.hdslb.com/bfs/archive/art.jpg', videos: 3,
    pages: [1, 2, 3].map(page => ({ page, cid: 20 + page, duration: page * 10, part: `小节 ${page}` })),
  }
  const nav = { isLogin: true, vipStatus: 1, wbi_img: { img_url: 'a'.repeat(32) + '.png', sub_url: 'b'.repeat(32) + '.png' } }
  const play = {
    quality: 116, accept_quality: [116, 120], timelength: 30240,
    support_formats: [{ quality: 116 }, { quality: 120, need_vip: true }],
    dash: { duration: 31, video: [hd(), uhd()], audio: [aac()], dolby: { type: 0, audio: null }, flac: { display: true, audio: flac() } },
  }
  const player = {
    cid: 23, aid: 11, bvid,
    subtitle: { subtitles: [
      { lan: 'zh-Hans', ai_type: 0, type: 0, subtitle_url: sub + 'a' },
      { lan: 'ai-zh', ai_type: 1, type: 1, subtitle_url: sub + 'b' },
    ] },
    view_points: [{ from: 1.25, to: 5, content: '章节' }],
  }
  const f = { view, nav, play, player, calls, config: {}, override: () => undefined }
  const fetchImpl = async (input, options) => {
    const { hostname, pathname, searchParams, protocol } = new URL(input)
    const request = {
      hostname, path: pathname, protocol, params: searchParams, headers: new Headers(options.headers),
      method: options.method || 'GET', redirect: options.redirect, signal: options.signal,
    }
    calls.push(request)
    const reply = await f.override(request)
    if (reply) return reply
    if (hostname === 'b23.tv') return Response.redirect(direct + '?p=3')
    if (hostname === 'api.bilibili.com') {
      if (pathname === '/x/web-interface/view') return json(view)
      if (pathname === '/x/web-interface/nav') return json(nav)
      if (pathname === '/x/player/wbi/playurl') return json(play)
      if (pathname === '/x/player/wbi/v2') return json(player)
    }
    if (hostname === 'aisubtitle.hdslb.com') return Response.json({ body: [{ from: 0.9, to: 2.25, content: '两行\n字幕' }] })
    if (['fixture.bilivideo.com', 'i0.hdslb.com'].includes(hostname)) {
      const headers = { 'content-length': '3', etag: '"v1"' }
      return new Response(request.method === 'HEAD' ? null : Buffer.from('raw'), { headers })
    }
    throw new Error('Unexpected endpoint')
  }
  f.plan = (source = direct + '?p=3', signal) => planBili(source, { config: f.config, signal, fetchImpl })
  return f
}

test('冻结指定 P 的完整授权 DASH 清单；优先画幅、分开保留 FLAC 和平台时间文本', async () => {
  const f = fixtures()
  f.override = ({ path, method }) => path === '/uhd' && method === 'HEAD'
    ? new Response(null, { headers: { 'content-length': '2147483648', etag: '"large"' } }) : undefined
  const plan = await f.plan()
  const [item] = plan.items
  assert.equal(plan.platform, 'bilibili')
  assert.equal(plan.sourceId, bvid)
  assert.equal(plan.part, 3)
  assert.match(plan.version, /23/)
  assert.deepEqual([plan.title, plan.author, plan.description], ['示例', '作者', '简介\n第二行'])
  assert.equal(plan.published, '2025-01-01T00:00:00.000Z')
  assert.deepEqual([plan.items.length, item.kind, item.duration, item.width, item.height], [1, 'video', 30.24, 3840, 2160])
  assert.equal(item.audioState, 'separate')
  assert.equal(item.audioOffset, undefined)
  assert.equal(item.object.bytes, 2147483648)
  assert.equal(item.audio.bytes, 3)
  assert.match(item.quality, /120.*60.*30251/)
  assert.match(item.quality, /原声身份未证实/)
  assert.ok(!JSON.stringify(plan).includes('fixture-private'))
  assert.deepEqual(plan.chapters, [{ start: 1.25, end: 5, text: '章节' }])
  assert.deepEqual(plan.captions.map(t => [t.id, t.lang, t.kind, t.item]), [['S1', 'zh-Hans', 'manual', 1], ['S2', 'ai-zh', 'auto', 1]])
  assert.deepEqual(plan.captions[1].events, [{ start: 0.9, end: 2.25, text: '两行\n字幕' }])
  for (const r of f.calls.filter(c => c.path.startsWith('/x/player/'))) {
    assert.equal(r.params.get('cid'), '23')
    assert.match(r.params.get('w_rid'), /^[0-9a-f]{32}$/)
  }
  const first = f.calls.find(c => c.path.endsWith('playurl'))
  assert.deepEqual(['qn', 'fourk', 'fnval'].map(k => first.params.get(k)), ['127', '1', '4048'])
  assert.ok(!f.calls.some(c => c.hostname.endsWith('bilivideo.com') && c.method !== 'HEAD'))
  assert.equal(await (await item.audio.open()).text(), 'raw')
  assert.equal(await (await plan.cover.open()).text(), 'raw')
  assert.ok(f.calls.every(c => c.protocol === 'https:'))
})

test('P 越界、重复、无 P 歧义、换片、目录缺项和试看都不可就绪', async () => {
  for (const query of ['', '?p=99', '?p=0', '?p=2&p=3', '?p=-1', '?p=1.5', '?p=3&cid=21']) {
    const f = fixtures()
    await assert.rejects(f.plan(direct + query), { code: 'SOURCE_MISMATCH' })
    assert.ok(!f.calls.some(r => r.path.endsWith('playurl')))
  }
  for (const change of [f => { f.view.bvid = 'BV' + '2'.repeat(10) }, f => { f.view.pages.shift() },
    f => { f.view.pages[1].page = 4 }, f => { f.view.pages[1].cid = 23 }, f => { f.play.cid = 21 },
    f => { f.view.pages[2].is_trial = 1 }, f => { f.play.dash.flac.audio.duration = 20 },
    f => { f.play.timelength = 10000 }, f => { f.play.is_preview = 1 }, f => { f.play.dash.audio[0].cid = 21 }]) {
    const f = fixtures()
    change(f)
    await assert.rejects(f.plan(), e => ['SOURCE_MISMATCH', 'MISSING_REQUIRED', 'SOURCE_RESTRICTED'].includes(e.code))
    assert.ok(!f.calls.some(r => r.hostname.endsWith('bilivideo.com')))
  }
  const f = fixtures()
  f.view.videos = 1
  f.view.pages = [f.view.pages[2]]
  f.view.pages[0].page = 1
  f.view.cid = 23
  assert.equal((await f.plan('https://www.bilibili.com/video/av11/')).part, 1)
})

test('授权清单明示的高档缺项按 QN 复核，不能把缺失、换版或 403 当低档许可', async () => {
  for (const scenario of ['full', 'missing', 'changed', 'denied']) {
    const f = fixtures()
    f.override = ({ path, params }) => {
      if (!path.endsWith('playurl')) return
      const candidate = structuredClone(f.play)
      if (params.get('qn') === '127' || scenario === 'missing') candidate.dash.video.pop()
      else if (scenario === 'changed') candidate.dash.video[0].baseUrl = url('other')
      else if (scenario === 'denied') return new Response(null, { status: 403 })
      return json(candidate)
    }
    if (scenario === 'full') assert.equal((await f.plan()).items[0].width, 3840)
    else await assert.rejects(f.plan(), { code: { missing: 'QUALITY_UNVERIFIED', changed: 'SOURCE_MISMATCH', denied: 'SOURCE_RESTRICTED' }[scenario] })
    assert.deepEqual(f.calls.filter(r => r.path.endsWith('playurl')).map(r => r.params.get('qn')), ['127', '120'])
  }
  const f = fixtures()
  f.nav.vipStatus = 0
  f.play.dash.video.pop()
  assert.equal((await f.plan()).items[0].width, 1920)
})

test('拒绝候选覆盖缺口；同分辨率逐项比较帧率、HDR 与同编码带宽，不跨编码比码率', async () => {
  for (const change of [f => { delete f.play.accept_quality }, f => { f.play.dash.has_more = true },
    f => { f.play.support_formats[1].codecs = ['hev1.1.6.L120', 'av01.0.08M.08'] },
    f => { delete f.play.dash.video[1].width }, f => { f.play.dash.video[1].is_interpolated = true },
    f => { f.play.dash.dolby.type = 1 }, f => { f.play.dash.flac.audio = null },
    f => { f.play.dash.audio_tracks = [{ id: 1 }] }]) {
    const f = fixtures()
    change(f)
    await assert.rejects(f.plan(), { code: 'QUALITY_UNVERIFIED' })
    assert.ok(!f.calls.some(c => c.method === 'HEAD'))
  }
  const f = fixtures()
  f.play.dash.video = [
    { ...hd(), id: 116, bandwidth: 50000000 },
    { ...hd(), id: 120, codecid: 12, is_hdr: true, bandwidth: 100000, baseUrl: url('hdr') },
    { ...hd(), id: 125, codecid: 12, bandwidth: 90000, baseUrl: url('small') },
    { ...hd(), id: 126, codecid: 12, frameRate: '24', baseUrl: url('slow') },
  ]
  await f.plan()
  assert.equal(f.calls.find(c => c.method === 'HEAD').path, '/hdr')
  // With equal specifications but different codecs the stable ID breaks ties.
  f.play.dash.video = [hd(), { ...hd(), id: 120, codecid: 12, bandwidth: 1, baseUrl: url('hevc') }]
  f.calls.length = 0
  await f.plan()
  assert.equal(f.calls.find(c => c.method === 'HEAD').path, '/hevc')
})

test('先认原声与语言，译配无损不替代；同角色纳入 Dolby，同时拒绝缺轨与语言歧义', async () => {
  const f = fixtures()
  f.play.dash.flac.audio = { ...flac(), role: 'dubbed', lang: 'en' }
  f.play.dash.audio = [{ ...aac(), role: 'original', lang: 'zh' }]
  const original = (await f.plan()).items[0]
  assert.match(original.quality, /30280 AAC 原声/)
  f.play.dash.audio.push({ ...aac(), id: 30232, role: 'original', lang: 'en' })
  await assert.rejects(f.plan(), { code: 'QUALITY_UNVERIFIED' })
  f.play.dash.audio = []
  await assert.rejects(f.plan(), { code: 'MISSING_REQUIRED' })
  f.play.dash.flac = null
  await assert.rejects(f.plan(), { code: 'MISSING_REQUIRED' })
  f.play.has_audio = false
  const silent = (await f.plan()).items[0]
  assert.equal(silent.audioState, 'absent')
  assert.ok(!silent.audio)
  delete f.play.has_audio
  f.play.dash.audio = [{ ...aac(), channels: 2 }]
  f.play.dash.dolby = { type: 1, audio: [{ id: 30250, codecs: 'ec-3', channels: 6, base_url: url('surround') }] }
  assert.match((await f.plan()).items[0].quality, /30250 EAC3/)
})

test('Bili nested access: locked subtitle aliases, subtitle containers and protected DASH groups cannot grant their children', async () => {
  for (const edit of [s => { s.is_restricted = true }, s => { s.need_login_subtitle = true },
    s => { s.subtitles[1].is_lock = 1; s.subtitles[1].subtitle_url = 'https:' + sub + 'a' }]) {
    const f = fixtures()
    edit(f.player.subtitle)
    const plan = await f.plan()
    assert.equal(f.calls.filter(c => c.hostname === 'aisubtitle.hdslb.com').length, 0)
    assert.equal(plan.captions.length, 0)
    assert.ok(plan.missing.some(m => m.endsWith(':restricted')))
    assert.equal(plan.chapters.length, 1)
  }
  for (const edit of [p => { p.dash.flac.is_drm = true }, p => { p.support_formats[1].is_preview = 1 }]) {
    const f = fixtures()
    edit(f.play)
    await assert.rejects(f.plan(), { code:'SOURCE_RESTRICTED' })
    assert.equal(f.calls.filter(c => c.method === 'HEAD').length, 0)
  }
})

test('旁轨局部缺失保留原序，未知、受限、失败和明确没有分别报告', async () => {
  const f = fixtures()
  f.player.subtitle.subtitles[0].is_lock = true
  f.player.subtitle.subtitles.push({ lan: 'en', subtitle_url: sub + 'bad' })
  f.player.view_points = []
  f.override = ({ path }) => path.endsWith('bad') ? Response.json({ body: [{ from: 2, to: 2, content: 'x' }] }) : undefined
  const plan = await f.plan()
  assert.deepEqual(plan.captions.map(c => c.id), ['S2'])
  assert.deepEqual(plan.missing.sort(), ['S1:restricted', 'S3:failed', 'chapters:absent'])
  f.player.cid = 21
  f.view.pic = ''
  const wrong = await f.plan()
  assert.deepEqual(wrong.captions, [])
  assert.deepEqual(wrong.missing.sort(), ['captions:failed', 'chapters:failed', 'cover:absent'])
  f.override = ({ path }) => path.endsWith('/v2') ? new Response(null, { status: 403 }) : undefined
  assert.deepEqual((await f.plan()).missing.sort(), ['captions:restricted', 'chapters:restricted', 'cover:absent'])
  f.override = ({ path }) => path.endsWith('/v2') ? json({}) : undefined
  assert.deepEqual((await f.plan()).missing.sort(), ['captions:unknown', 'chapters:unknown', 'cover:absent'])
})

test('短链逐跳约束、只向固定 API 按域和路径发送私有会话，不把登录态发给字幕和媒体', async () => {
  const f = fixtures()
  const entry = (domain, path, name) => [domain, 'TRUE', path, 'TRUE', 0, name, 'fixture-private'].join('\t')
  const cookiesFile = join(root, 'jar')
  await writeFile(cookiesFile, [entry('.bilibili.com', '/', 'common'), entry('.bilibili.com', '/x/player/', 'play'),
    entry('.bilivideo.com', '/', 'wrong'), entry('.hdslb.com', '/', 'wrong'), entry('.b23.tv', '/', 'wrong')].join('\n'))
  f.config = { cookiesFile, cookieText: entry('.bilibili.com', '/', 'shadow') }
  const plan = await f.plan('https://b23.tv/test')
  await (await plan.items[0].object.open()).body.cancel()
  await (await plan.items[0].audio.open()).body.cancel()
  await (await plan.cover.open()).body.cancel()
  assert.equal(plan.part, 3)
  for (const r of f.calls) {
    const names = (r.headers.get('cookie') || '').split('; ').filter(Boolean).map(c => c.split('=')[0]).sort()
    assert.deepEqual(names, r.hostname !== 'api.bilibili.com' ? [] : r.path.startsWith('/x/player/') ? ['common', 'play'] : ['common'])
    assert.equal(r.redirect, r.hostname === 'b23.tv' ? 'manual' : 'error')
    assert.ok(!r.headers.has('authorization'))
    if (r.hostname.endsWith('bilivideo.com') && r.method === 'GET') {
      assert.equal(r.headers.get('if-match'), '"v1"')
      assert.ok(!r.headers.has('range'))
    }
  }
  f.config = { biliCookie: 'Cookie: SESSDATA=fixture' }
  f.nav.isLogin = false
  await assert.rejects(f.plan(), { code: 'SOURCE_RESTRICTED' })
})

test('忽略页面中的伪 BV；拦截降级、越域、跳转、错误 CID，不走备选源', async () => {
  for (const input of [`https://invalid.example/?x=${bvid}`, direct.replace('https:', 'http:'),
    direct.replace('www.', 'u@www.'), direct.replace('.com', '.com.invalid'), direct.replace('.com', '.com:1234')]) {
    const f = fixtures()
    await assert.rejects(f.plan(input), { code: 'SOURCE_MISMATCH' })
    assert.equal(f.calls.length, 0)
  }
  for (const next of ['https://invalid.example/', direct + '?p=2', 'http://b23.tv/test']) {
    const f = fixtures()
    f.override = () => Response.redirect(next)
    await assert.rejects(f.plan('https://b23.tv/test?p=3'), { code: 'SOURCE_MISMATCH' })
    assert.equal(f.calls.length, 1)
  }
  for (const dest of ['https://fixture.bilivideo.com.invalid/v', 'http://fixture.bilivideo.com/v', 'file:///x',
    'https://api.bilibili.com/x/', 'https://127.0.0.1/v', cdn + 'upgcxcode/21/00/21/v']) {
    const f = fixtures()
    f.play.dash.video[1].base_url = dest
    f.play.dash.video[1].backupUrl = [url('replacement')]
    await assert.rejects(f.plan(), { code: 'SOURCE_MISMATCH' })
    assert.ok(f.calls.every(r => r.hostname === 'api.bilibili.com'))
  }
  const f = fixtures()
  f.view.pic = 'https://other.invalid/pic'
  f.player.subtitle.subtitles[0].subtitle_url = 'https://other.invalid/sub'
  assert.deepEqual((await f.plan()).missing.sort(), ['S1:failed', 'cover:failed'])
  assert.ok(!f.calls.some(r => r.hostname.endsWith('.invalid')))
})

test('只接受冻结端点的完整 200，长度或强 ETag 改变即取消，403 不换档或备线', async () => {
  for (const [status, more] of [[206], [302, { location: url('other') }], [403], [200, { etag: '"updated"' }],
    [200, { 'content-range': 'bytes 0-2/6' }], [200, { 'content-length': '2' }], [200, { 'content-encoding': 'gzip' }],
    [200, { 'content-type': 'text/html' }]]) {
    const f = fixtures()
    f.play.dash.video[1].backupUrl = [url('backup')]
    const resource = (await f.plan()).items[0].object
    let cancelled = false
    f.override = () => new Response(new ReadableStream({ cancel() { cancelled = true } }), {
      status, headers: { 'content-length': '3', etag: '"v1"', ...more },
    })
    await assert.rejects(resource.open(), { code: status === 403 ? 'SOURCE_RESTRICTED' : 'INTEGRITY_FAILED' })
    assert.ok(cancelled)
    assert.deepEqual(f.calls.filter(c => c.hostname.endsWith('bilivideo.com') && c.method === 'GET').map(c => c.path), ['/uhd'])
  }
  const f = fixtures()
  f.override = ({ path }) => path === '/uhd' ? new Response(null) : undefined
  await assert.rejects(f.plan(), { code: 'INTEGRITY_FAILED' })
  f.override = ({ path, method }) => path === '/uhd' ? new Response(method === 'HEAD' ? null : new Uint8Array(3), { headers: { 'content-length': '3' } }) : undefined
  const single = (await f.plan()).items[0].object
  assert.equal(single.canResume, false)
  assert.equal((await (await single.open()).arrayBuffer()).byteLength, 3)
  f.override = ({ path, method }) => path === '/uhd' && method === 'HEAD' ? new Response(null,
    { headers: { 'content-length': '3', 'content-md5': 'AAAAAAAAAAAAAAAAAAAAAA==' } }) : undefined
  const corrupt = (await f.plan()).items[0].object
  await assert.rejects((await corrupt.open()).arrayBuffer(), { code: 'INTEGRITY_FAILED' })
  f.play.dash.video[1].size = 4
  f.override = () => undefined
  await assert.rejects(f.plan(), { code: 'INTEGRITY_FAILED' })
})

test('元数据头和流同时限量，取消传到获取及读取，底层异常无原文外泄', async () => {
  for (const declared of [true, false]) {
    const f = fixtures()
    let cancelled = false
    f.override = () => new Response(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)) }, cancel() { cancelled = true },
    }), { headers: declared ? { 'content-length': '3000000' } : {} })
    await assert.rejects(f.plan(), { code: 'SOURCE_LIMIT' })
    assert.ok(cancelled)
  }
  const f = fixtures()
  const controller = new AbortController()
  const plan = await f.plan(undefined, controller.signal)
  const count = f.calls.length
  await assert.rejects(plan.items[0].object.open(AbortSignal.abort()), { code: 'ABORTED' })
  controller.abort(new Error('fixture-private'))
  await assert.rejects(plan.items[0].audio.open(), { code: 'ABORTED' })
  await assert.rejects(f.plan(undefined, controller.signal), { code: 'ABORTED' })
  assert.equal(f.calls.length, count)
  for (const reply of [() => { throw new Error('fixture-private') }, () => Response.json({ code: -403, message: 'fixture-private' })]) {
    f.override = reply
    await assert.rejects(f.plan(), e => /^SOURCE_(?:RESTRICTED|UNAVAILABLE)$/.test(e.code) && !e.message.includes('fixture-private') && !e.cause)
  }
})

test('匿名授权清单：不忽略同档多编码，不把用户身份失配当作匿名', async () => {
  const f = fixtures()
  f.nav = { ...f.nav, isLogin: false, vipStatus: 0 }
  f.override = ({ path }) => path.endsWith('/nav') ? Response.json({ code: -101, data: f.nav }) : undefined
  const codecs = ['avc1.640032', 'hev1.1.6.L120.90', 'av01.0.08M.08']
  f.play.quality = 32
  f.play.accept_quality = [80, 32]
  f.play.support_formats = [{ quality: 80, need_login: true }, { quality: 32, codecs }]
  f.play.dash.video = codecs.map((codec, i) => ({ ...hd(), id: 32, width: 852, height: 480, codecs: codec,
    codecid: [7, 12, 13][i], frameRate: 30, baseUrl: url('480-' + i) }))
  f.play.dash.flac = null
  f.play.dash.audio = [{ ...aac(), id: 30216, bandwidth: 60000, baseUrl: url('lower') }, aac()]
  const [item] = (await f.plan()).items
  assert.deepEqual([item.width, item.height], [852, 480])
  assert.match(item.quality, /30280/)
  assert.equal(f.calls.filter(r => r.path.endsWith('playurl')).length, 1)
  f.config.cookieText = ['.bilibili.com', 'TRUE', '/x/player', 'TRUE', '0', 'SESSDATA', 'fixture'].join('\t')
  await assert.rejects(f.plan(), { code: 'SOURCE_RESTRICTED' })
})

test('同链接新版本与之前计划隔离；不接纳分段、中途取消和来路不明的音轨', async () => {
  const f = fixtures()
  const first = await f.plan()
  f.view.pages[2].cid = f.player.cid = 24
  f.play.dash.video[1].base_url = url('different')
  const second = await f.plan()
  assert.notEqual(first.version, second.version)
  await (await first.items[0].object.open()).body.cancel()
  assert.equal(f.calls.at(-1).path, '/uhd')
  f.play.dash.video[1].SegmentList = [{ id: 1 }]
  await assert.rejects(f.plan(), { code: 'MISSING_REQUIRED' })
  delete f.play.dash.video[1].SegmentList
  f.play.dash.audio.push({ ...aac(), id: 99999 })
  await assert.rejects(f.plan(), { code: 'QUALITY_UNVERIFIED' })
  f.play.dash.audio.pop()
  const controller = new AbortController()
  f.override = ({ path }) => { if (path.endsWith('/v2')) controller.abort() }
  await assert.rejects(f.plan(undefined, controller.signal), { code: 'ABORTED' })
  assert.ok(f.calls.at(-1).signal.aborted)
})

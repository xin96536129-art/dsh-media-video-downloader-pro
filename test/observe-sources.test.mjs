// Exercise the registered tools from the *link*, not an imported copy. HTTP is
// an offline fixture. The job, bytes, FFmpeg, navigation and recall are real.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { root, harness, cleanup, participant, sha, original, manifest } from './observe-harness.mjs'

after(cleanup)
const { getJob } = await import('../lib/jobs.mjs')
const { sourceGateway } = await import('../lib/sources/index.mjs')
const { bindDetails, sourceType } = await import('../lib/sources/manifest.mjs')
const { resolvePlan, ingest } = await import('../lib/observe/ingest.mjs')
const { createDownloadPlan } = await import('../lib/download-plan.mjs')
const { createDownloader } = await import('../lib/downloads.mjs')
const { normalize: xhsInfo } = await import('../lib/engines/xhs.mjs')
const { singleVideo } = await import('../lib/engines/grabber/resolve.js')
const { buildYtdlpVariants } = await import('../lib/engines/quality.mjs')
const { pin, publicHost } = await import('../lib/sources/transport.mjs')
const exe = ['ffmpeg','ffprobe'].every(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status === 0)
const ff = args => execFileSync('ffmpeg', ['-v','error','-nostdin', ...args], { windowsHide: true, timeout: 20000 })
const encoders = exe ? ff(['-encoders']).toString() : ''
const video = exe && ff(['-f','lavfi','-i','testsrc2=size=192x108:r=12:d=1','-f','lavfi','-i','anullsrc=r=48000:cl=mono:d=1',
  '-c:v','mpeg4','-bf','0','-c:a','aac','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1'])
const image = exe && ff(['-f','lavfi','-i','testsrc=s=192x108:d=1','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'])
const dy = 'https://v.douyin.com/Offline123/', id = '7600123456789123456', direct = `https://www.douyin.com/video/${id}`
const xhsId = 'a'.repeat(24), xhs = 'https://xhslink.com/a/Offline123'
const secret = randomUUID(), visitor = randomUUID()
const endpoint = 'https://aweme.snssdk.com/aweme/v1/playwm/?video_id=fixture&ratio=720p'
const file = `https://v3.douyinvod.com/fixture.mp4?sig=${secret}`
const img = 'https://p3.douyinpic.com/image.png'
const short = url => new Response(null, { status: 302, headers: { Location: url } })
const html = s => new Response(`<script>${s};</script>`, { headers: { 'Content-Type': 'text/html' } })
const item = () => ({ aweme_id: id, desc: '第一段\n第二段', item_title: '标本记录', author: { nickname: '甲' },
  create_time: 1700000000, video: { width: 192, height: 108, duration: 1000, vid: 'fixture', play_addr: { url_list: [endpoint] },
    origin_cover: { url_list: [img] }, video_subtitle_list: [{ format: 'vtt', language_code: 'zh', url: 'https://v3.douyinvod.com/sub.vtt' }] },
  chapter_list: [{ timestamp: 100, desc: '开始' }] })
function asset(bytes, type, method, tag = `"${sha(bytes)}"`) {
  return new Response(method === 'HEAD' ? null : bytes, { headers: { 'Content-Type': type, 'Content-Length': String(bytes.length), ETag: tag } })
}
function setup(t, h) {
  const log = [], state = { item: item(), log }
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real; assert.ok(!log.some(r => r.unexpected), JSON.stringify(log.map(x => x.host))) })
  globalThis.fetch = async (raw, opts = {}) => {
    const url = new URL(raw), headers = new Headers(opts.headers), method = opts.method ?? 'GET'
    const entry = { host: url.hostname, path: url.pathname, method, ratio: url.searchParams.get('ratio'),
      approvals: h.approvals.length, range: headers.get('range'), match: headers.get('if-match'), cookie: !!headers.get('cookie') }
    log.push(entry)
    if (state.offline) { entry.unexpected = true; throw Error('unexpected request') }
    if (url.href === dy) return short(state.redirect ?? direct + '?tracking=removed')
    if (state.probeLanding && url.href === direct + '?tracking=removed') return html('')
    if (url.hostname === 'ttwid.bytedance.com') return new Response(null, { headers: { 'Set-Cookie': `ttwid=${visitor}; Max-Age=60` } })
    if (url.hostname === 'www.iesdouyin.com' && url.pathname === `/share/video/${id}/`) {
      const feed = [{ aweme_id: '7'.repeat(19), desc: '推荐作品' }, state.item]
      return html('window._ROUTER_DATA = ' + JSON.stringify({ loaderData: { entry: { videoInfoRes: { item_list: feed } } } }))
    }
    if (url.hostname === 'aweme.snssdk.com' && entry.range === 'bytes=0-0') return short(state.cdn ?? file)
    if (url.href === xhs) return short(`https://www.xiaohongshu.com/explore/${xhsId}?xsec_token=${secret}`)
    if (url.hostname === 'www.xiaohongshu.com') {
      const note = { noteId: xhsId, type: 'video', title: '离线样本', desc: '图注', user: { nickname: '乙' },
        video: { consumer: { originVideoKey: 'origin.mp4' }, capa: { duration: 1 }, media: { stream: { h264: [
          { width: 96, height: 54, masterUrl: 'https://sns-video-bd.xhscdn.com/low.mp4' }] } } } }
      return html('window.__INITIAL_STATE__ = ' + JSON.stringify({ noteData: { data: { noteData: note } } }))
    }
    if (url.pathname === '/sub.vtt') return new Response('WEBVTT\n\n00:00.100 --> 00:00.600\n原始字幕\n')
    if (url.href === file && entry.range && !state.restricted) return new Response(video.subarray(0,1), { status:206,
      headers:{ 'Content-Range':`bytes 0-0/${video.length}`, 'Content-Length':'1', 'Content-Type':'video/mp4', ETag:state.tag ?? `"${sha(video)}"` } })
    if (state.failure && (url.href === img || url.href === file) && method === 'GET') return state.failure()
    if (url.href === img) return asset(image, 'image/png', method)
    if (url.href === file || url.href === 'https://sns-video-bd.xhscdn.com/origin.mp4') {
      if (state.restricted) return new Response(null, { status: 403 })
      if (state.truncated && method === 'GET') return new Response(video.subarray(0,-1), { headers: {
        'Content-Type':'video/mp4', 'Content-Length':String(video.length), ETag:`"${sha(video)}"` } })
      if (state.changed && method === 'GET') return asset(video, 'video/mp4', method, '"other"')
      return asset(video, 'video/mp4', method, state.tag)
    }
    entry.unexpected = true
    throw Error('unexpected request')
  }
  return state
}
const run = (name, fn) => test(name, { skip: !exe && 'requires FFmpeg and ffprobe' }, async t => {
  const h = await harness()
  t.after(h.stop)
  const state = setup(t, h)
  await fn(h, state)
  assert.ok(!JSON.stringify(h.approvals).includes(secret) && !JSON.stringify(h.approvals).includes(visitor))
})

run('Douyin link → exact work, original, audio, text, continuous scan, offline ref and real end of pagination', async (h, state) => {
  const open = await h.call({ action: 'open', source: dy })
  assert.ok(open.ok, open.message)
  const result = await h.jobs.get(open.jobId).done
  assert.equal(result.status, 'completed', result.detail)
  const handle = JSON.parse(result.result).mediaId
  state.offline = true
  assert.equal(h.approvals.length, 1)
  assert.equal(h.saved.size, 0)
  assert.ok(state.log.every(r => r.approvals >= 1))
  assert.deepEqual(state.log.filter(r => r.cookie).map(r => r.host), ['www.iesdouyin.com'])
  assert.deepEqual(state.log.filter(r => r.ratio).map(r => [r.method, r.ratio]), [['GET','default']])
  assert.deepEqual(state.log.filter(r => r.path === '/fixture.mp4' && !r.range).map(r => [r.approvals, r.match]), [[1, `"${sha(video)}"`]])
  const first = await h.page(handle, { fields: ['catalog','title','body','captions','chapters','author'] })
  assert.ok(!JSON.stringify(first).includes(secret))
  const entry = first.catalog.items[0]
  assert.equal(first.catalog.platform, 'douyin')
  assert.equal(first.catalog.selection, 'authorized-catalog')
  assert.ok(open.message.includes(first.catalog.manifestVersion))
  assert.equal(entry.bytes, video.length)
  assert.deepEqual(entry.tracks, ['V1','A1','S1'])
  assert.deepEqual([entry.analysis.video.decoded, entry.analysis.video.pairs, entry.audio], [12,11,'embedded'])
  assert.ok(entry.analysis.sound.samples >= 48000 && !entry.analysis.sound.heard)
  assert.match(JSON.stringify(first.text), /原始字幕/)
  assert.match(JSON.stringify(first.text), /开始/)
  assert.doesNotMatch(JSON.stringify(first.text), /推荐作品/)
  const change = await h.page(handle, { fields: ['changes'] })
  const ref = change.changes.entries.at(-1).ref
  const full = await h.page(handle, { refs: [ref], clean: true })
  assert.equal(full.version, first.version)
  assert.deepEqual((await h.page(handle, { refs: [ref], clean: true })).images, full.images)
  assert.equal(full.images[0].readUInt32BE(16), 192)
  const frames = []
  let view = { fields: ['frames'], frames: 'all', span: [entry.videoStart,entry.videoEnd] }
  while (view) {
    const page = await h.page(handle, view)
    assert.equal(page.version, first.version)
    frames.push(...page.frames.map(f => f.index))
    assert.ok(frames.length <= 12 && page.frames.length)
    view = page.cursor ? { cursor: page.cursor } : null
  }
  assert.deepEqual(frames, Array.from({ length: 12 }, (_,i) => i))
  const report = (await h.page(handle, { fields: ['coverage'] })).coverage
  assert.equal(report.acquired[0].unreturned, 0)
  assert.equal(report.modelReceipt, 'unknown')
  assert.equal((await h.call({ action: 'release', id: handle })).ok, true)
  assert.equal((await h.call({ action: 'read', id: handle, view: { refs: [ref] } })).code, 'NOT_FOUND')
})

run('Douyin: rejected combined approval performs zero network, including media GET', async (h, state) => {
  h.services.approval.request = ({ reason }) => { h.approvals.push(reason); return 'rejected' }
  const open = () => h.call({ action: 'open', source: dy })
  assert.equal((await open()).code, 'APPROVAL_REJECTED')
  assert.equal(state.log.length, 0)
  assert.equal((await open()).code, 'APPROVAL_REJECTED')
  assert.ok(!state.log.some(x => x.method === 'GET' && /\.(mp4|png)$/.test(x.path)))
  assert.equal(h.jobs.size, 0)
})

run('Douyin: block cross-site redirects, wrong work IDs, malformed validators, swapped editions and lower quality', async (h, state) => {
  const open = () => h.call({ action: 'open', source: dy })
  state.redirect = 'https://127.0.0.1/video/' + id
  assert.equal((await open()).code, 'SOURCE_MISMATCH')
  delete state.redirect
  state.item.aweme_id = '9'.repeat(19)
  assert.equal((await open()).code, 'SOURCE_MISMATCH')
  state.item = item()
  state.restricted = true
  assert.equal((await open()).code, 'SOURCE_RESTRICTED')
  state.restricted = false
  state.cdn = 'https://v3.douyinvod.com.example.org/fixture.mp4'
  assert.equal((await open()).code, 'SOURCE_MISMATCH')
  delete state.cdn
  state.tag = 'W/invalid'
  assert.equal((await open()).code, 'INTEGRITY_FAILED')
  delete state.tag
  state.changed = true
  const changed = await h.jobs.get(await h.start(dy)).done
  assert.match(changed.detail, /^VERSION_CHANGED · FETCHING \d+ ms \/ 任务 \d+ ms$/)
  state.changed = false
  state.truncated = true
  assert.match((await h.jobs.get(await h.start(dy)).done).detail, /^INTEGRITY_FAILED item=1 · FETCHING \d+ ms \/ 任务 \d+ ms$/)
  state.truncated = false
  state.item.video.has_audio = false
  assert.match((await h.jobs.get(await h.start(dy)).done).detail, /^SOURCE_MISMATCH · INSPECTING \d+ ms \/ 任务 \d+ ms$/)
  state.item = item()
  state.item.video.width = 384
  assert.match((await h.jobs.get(await h.start(dy)).done).detail, /^QUALITY_UNVERIFIED item=1 · INSPECTING \d+ ms \/ 任务 \d+ ms$/)
  state.item.video.width = 1920; state.item.video.height = 1080
  const partial = await h.jobs.get(await h.start(dy)).done
  assert.match(partial.detail, /QUALITY_UNVERIFIED/)
  assert.equal((await h.call({ action: 'list' })).message, '[]')
  assert.equal(h.saved.size, 0)
})

run('XHS video short link pins the original, never requests a lower variant, and supports offline timeline', async (h, state) => {
  const handle = await h.ready(xhs)
  state.offline = true
  const { catalog } = await h.page(handle, { fields: ['catalog'] })
  assert.equal(catalog.platform, 'xhs')
  assert.equal(catalog.items[0].analysis.video.decoded, 12)
  assert.deepEqual(state.log.filter(r => r.path.endsWith('mp4')).map(r => r.path), ['/origin.mp4','/origin.mp4'])
  assert.ok((await h.page(handle, { fields: ['timeline'] })).timeline.bins.length)
})

test('XHS preview wrappers and abbreviated sidebar projections do not create observation authority', () => {
  const active = new AbortController(), session = participant().session
  const sources = sourceGateway({ revision: () => active.signal, lifetime: active.signal })
  const note = { noteId: xhsId, type: 'video', title: 'fixture', video: { media: { stream: { h264: [
    { width: 192, height: 108, masterUrl: 'https://sns-video-bd.xhscdn.com/origin.mp4' }] } } } }
  const offer = state => sources.offer({ info: xhsInfo(note, xhsId, state) }, xhs, session, active.signal)
  assert.equal(offer(null), undefined)
  assert.equal(offer({ noteData: { data: { noteData: note, isPreview: true } } }), undefined)
  assert.equal(offer({ noteData: { data: { noteData: note }, error: 'unavailable' } }), undefined)
  assert.match(offer({ noteData: { data: { noteData: note } } }), /^probe:/)
  active.abort()
})

run('Douyin album: refuse missing slots, preserve original order; probe is not media permission', async (h, state) => {
  state.item.video = null
  const slot = { url_list: [img], width: 192, height: 108 }
  state.item.images = [slot,null,slot]
  assert.equal((await h.call({ action: 'open', source: dy })).code, 'QUALITY_UNVERIFIED')
  assert.equal(state.log.some(r => r.path === '/image.png'), false)
  state.item.images = [slot,slot]
  const result = await h.lens({ action: 'probe', url: direct })
  assert.ok(result.ok, result.message)
  assert.match(result.message, /未确认/)
  assert.match(result.observeSource, /^probe:/)
  assert.ok(!JSON.stringify(result).includes(img))
  const source = result.observeSource, before = state.log.length
  const other = { ...h.agent, session: { ...h.agent.session } }
  assert.equal((await h.call({ action: 'open', source }, other)).code, 'NOT_FOUND')
  assert.equal(state.log.length, before)
  const handle = await h.ready(source)
  state.offline = true
  assert.ok(state.log.slice(before).every(r => r.path === '/image.png' && !r.cookie))
  assert.equal((await h.call({ action: 'open', source })).code, 'NOT_FOUND')
  assert.deepEqual((await h.page(handle, { fields: ['frames'], items: [2,1] })).frames.map(f => f.item), [2,1])
})

run('same-turn short-link probe is single-flight; its long alias requests the original candidate, never a stale receipt', async (h, state) => {
  state.probeLanding = true
  state.item.video = null
  state.item.images = [{ url_list: [img], width: 192, height: 108 }]
  const send = h.hooks.get('session/event')
  let seq = 0
  const event = (name, callId) => send(h.agent.session, { seq: ++seq, type:'tool/call', data:{ name, callId, turn:1 } })
  h.agent.session.isOwnSeq = n => n > 0
  event('video_lens', 'probe')
  const requests = await Promise.all([1,2].map(() => h.lens({ action:'probe', url:dy })))
  const [first] = requests.filter(r => r.ok)
  assert.equal(requests.filter(r => r.ok).length, 1)
  assert.match(first.observeSource, /^probe:/)
  assert.match(requests.find(r => !r.ok).message, /未重新解析/)
  const before = state.log.length
  assert.match((await h.lens({ action:'probe', url:dy })).message, /已解析，未重新解析/)
  assert.match((await h.lens({ action:'probe', url:direct })).message, /已解析，未重新解析/)
  const open = (source, callId) => {
    event('video_observe', callId)
    return h.tool.execute({ action:'open', source }, { agent:h.agent, callId, signal:new AbortController().signal })
  }
  const hint = await open(direct, 'direct')
  assert.equal(hint.code, 'CANDIDATE_AVAILABLE')
  assert.ok(hint.message.includes(first.observeSource))
  assert.deepEqual([state.log.length, h.approvals.length], [before,0])
  const job = await open(first.observeSource, 'claim')
  assert.ok(job.ok, job.message)
  assert.equal((await h.jobs.get(job.jobId).done).status, 'completed')
  assert.equal(h.approvals.length, 1)
  assert.ok(state.log.slice(before).every(r => r.path === '/image.png' && !r.cookie))
  assert.equal((await open(first.observeSource, 'spent')).code, 'NOT_FOUND')
})

run('recovery: failed or stalled video GET has a safe job detail and never publishes a partially readable edition', async (h, state) => {
  const interrupted = () => new Response(new ReadableStream({ start(c) {
    c.enqueue(video.subarray(0, 3)); c.error(new DOMException(secret, 'TimeoutError'))
  } }), { headers: { 'content-type':'video/mp4', 'content-length':String(video.length), ETag:`"${sha(video)}"` } })
  for (const [reply, code, reason] of [
    [() => new Response(secret, { status:503 }), 'SOURCE_UNAVAILABLE', /503.*重试/],
    [() => new Response(secret, { status:412 }), 'VERSION_CHANGED', /412.*版本/],
    [interrupted, 'SOURCE_UNAVAILABLE', /超时/],
  ]) {
    state.failure = reply
    const id = await h.start(dy), result = await h.jobs.get(id).done
    assert.equal(result.status, 'failed')
    assert.match(result.detail, new RegExp(`^${code} item=1 · 原件传输`))
    assert.match(result.detail, reason)
    assert.ok(!result.detail.includes(secret) && !result.result)
    assert.equal((await h.call({ action: 'read', id })).code, 'NOT_FOUND')
    assert.equal((await h.call({ action: 'list' })).message, '[]')
    assert.equal(h.saved.size, 0)
  }
  delete state.failure
  const handle = await h.ready(dy)
  assert.equal(h.approvals.length, 4)
  const gets = state.log.filter(r => r.method === 'GET' && !r.range && r.path === '/fixture.mp4')
  assert.deepEqual(gets.map(r => r.approvals), [1,2,3,4])
  assert.ok(gets.every(r => r.match === `"${sha(video)}"`))
  state.offline = true
  const row = (await h.page(handle, { fields:['catalog'] })).catalog.items[0]
  assert.deepEqual([row.bytes, row.analysis.video.decoded, row.analysis.video.pairs], [video.length,12,11])
  assert.ok((await h.call({ action:'release', id:handle })).ok)
})

run('recovery: failed save status is not a receipt; a fresh explicit save gets the exact image and only then offers reuse', async (h, state) => {
  state.item.video = null
  state.item.images = [{ url_list: [img], width: 192, height: 108 }]
  async function save() {
    const { jobId } = await h.lens({ action:'download', url:direct })
    assert.ok(jobId)
    const job = getJob(jobId), deadline = Date.now() + 10000
    assert.ok(job.dir.startsWith(root))
    while (job.status === 'running' && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve))
    return h.lens({ action:'status', jobId })
  }
  state.failure = () => new Response(secret, { status:503, statusText:secret })
  const failed = await save()
  assert.ok(failed.ok && failed.status === 'error' && !failed.filePath && !failed.observeSource)
  assert.match(failed.message, /图片传输.*HTTP 503.*重试/)
  assert.ok(!JSON.stringify(failed).includes(secret))
  assert.equal((await h.call({ action:'open', source:`download:${failed.jobId}` })).code, 'NOT_FOUND')
  delete state.failure
  const good = await save()
  assert.equal(good.status, 'done')
  assert.equal(good.observeSource, `download:${good.jobId}`)
  assert.deepEqual(await readFile(good.filePath), image)
  assert.equal(state.log.filter(r => r.path === '/image.png' && r.method === 'GET').length, 2)
  assert.deepEqual([h.approvals.length,h.jobs.size,h.saved.size], [0,0,0])
})

run('permanent save and later local observation: session-bound, no redownload, replacement refused, release leaves output', async (h, state) => {
  state.item.video = null
  state.item.images = [{ url_list: [img], width: 192, height: 108 }]
  const started = await h.lens({ action: 'download', url: direct })
  assert.ok(started.ok && started.jobId, started.message)
  const job = getJob(started.jobId)
  assert.ok(job.dir.startsWith(root))
  const deadline = Date.now() + 10000
  while (job.status === 'running' && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve))
  assert.equal(job.status, 'done')
  const status = await h.lens({ action: 'status', jobId: job.id })
  const source = status.observeSource
  assert.equal(source, `download:${job.id}`)
  const fromWork = await h.ready(direct)
  const work = (await h.page(fromWork, { fields: ['catalog'] })).catalog
  state.offline = true
  assert.equal((await h.call({ action: 'open', source }, participant())).code, 'NOT_FOUND')
  const handle = await h.ready(source)
  const { catalog } = await h.page(handle, { fields: ['catalog'] })
  assert.equal(catalog.origin, 'douyin')
  assert.equal(catalog.originLocator, work.locator)
  assert.notEqual(catalog.manifestVersion, work.manifestVersion)
  assert.equal(catalog.selection, 'saved-selection')
  assert.equal(catalog.platform, 'download')
  assert.ok(catalog.missing.includes('quality:saved-selection'))
  assert.ok((await h.call({ action: 'release', id: handle })).ok)
  const path = job.items[0].file
  assert.deepEqual(await readFile(path), image)
  await writeFile(path, Buffer.alloc(image.length))
  assert.equal((await h.call({ action: 'open', source })).code, 'VERSION_CHANGED')
})

run('browser MP4: shared page identity, save, then verify the sealed video with all transports offline', async (h, state) => {
  const active = new AbortController(), signal = active.signal, session = h.agent.session
  const sources = sourceGateway({ revision: () => signal, lifetime: signal })
  const webpage = 'https://example.org/posts/1'
  const info = bindDetails({ source: 'browser', id: '', title: 'clip', webpage, videos: [{ id: '0', url: file }] }, { singleVideo: true })
  const proof = sources.offer({ info }, webpage, session, signal)
  const directPlan = await resolvePlan(proof, { signal, session, sources, genericFetch: globalThis.fetch })
  const other = createDownloadPlan({ ...info, webpage: 'https://example.org/posts/2' })
  assert.notEqual(directPlan.manifest.locator, other.manifest.locator)
  const download = createDownloader({ defaultReferer: () => 'https://example.org/' })
  let selection
  const submitted = await download({ url: webpage, info, args: {}, signal, config: { downloadDir: join(root, 'saved') },
    selected: m => { selection = m } })
  assert.equal(selection.locator, directPlan.manifest.locator)
  sources.remember(submitted.id, session, signal, selection)
  const job = getJob(submitted.id), until = Date.now() + 10000
  while (job.status === 'running' && Date.now() < until) await new Promise(resolve => setImmediate(resolve))
  assert.equal(job.status, 'done')
  assert.deepEqual(state.log.map(r => r.method), ['HEAD', 'GET'])
  state.offline = true
  const cached = await resolvePlan(`download:${job.id}`, { signal, session, sources })
  const dir = join(root, 'staged-video')
  await mkdir(dir)
  const snapshot = await ingest(cached, { signal, dir, progress() {}, reserve() {}, checkpoint() {}, holdIndex: () => () => {} },
    { ff: 'ffmpeg', ffprobe: 'ffprobe' })
  assert.equal(snapshot.originLocator, directPlan.manifest.locator)
  assert.equal(snapshot.items[0].main.hash, sha(video))
  assert.deepEqual([snapshot.items[0].analysis.video.decoded, snapshot.items[0].analysis.video.pairs], [12,11])
  assert.deepEqual(await readFile(job.items[0].file), video)
  active.abort()
})

run('read more than 128 pages by separate reauthorization; denied renewal retains same ref and same expiry', async (h, state) => {
  const handle = await h.ready(direct)
  state.offline = true
  const first = await h.page(handle, { fields: ['changes'] })
  for (let i = 1; i < 128; ++i) await h.page(handle, { fields: ['catalog'] })
  const view = { refs: [first.changes.entries[0].ref] }, approve = h.services.approval.request
  h.services.approval.request = ({ reason }) => { h.approvals.push(reason); return 'rejected' }
  assert.equal((await h.call({ action: 'read', id: handle, view })).code, 'APPROVAL_REJECTED')
  assert.match(h.approvals.at(-1), /新一批读取额度/)
  h.services.approval.request = approve
  const before = h.approvals.length
  assert.equal((await h.page(handle, view)).version, first.version)
  assert.equal(h.approvals.length, before + 1)
  assert.match(h.approvals.at(-1), /新一批读取额度.*本页/)
})

test('admission never upgrades an arbitrary URL, user path, token or login to a supported input', () => {
  for (const input of [direct+'?sig=private', 'https://example.org/main.mp4', 'http://v.douyin.com/short', file,
    'https://v.douyin.com@host.invalid/short', 'download:../../secret', 'probe:private', `${dy}#path`]) {
    assert.throws(() => sourceType(input), { code: 'UNSUPPORTED_SOURCE' })
  }
  for (const host of ['127.0.0.1','[::1]','router.local','localhost','test.internal']) assert.ok(!publicHost(host))
  const a = 'https://cdn.example.org/a.mp4', b = 'https://cdn.example.org/b.mp4'
  assert.ok(!singleVideo([{url:a,kind:'video',key:'resource'}],a))
  assert.ok(!singleVideo([{url:a,kind:'video',key:'dom-video'},{url:b,kind:'video'}],a))
  assert.ok(singleVideo([{url:a,kind:'video',key:'og:video'}],a))
})

test('attachment locators identify the visible file, not the transport or the spelling of its digest', async () => {
  const ids = [sha('first'), sha('second')]
  const content = ids.map(id => ({ type: 'file', attachment: { name: 'same.mp4', bytes: 20, attachmentId: `sha256:${id}` } }))
  const session = { surface: { nodes: [1] }, isOwnSeq: s => s === 1,
    readEvents: async () => [{ type: 'user/message', data: { source: { kind: 'user' }, content } }] }
  const options = { signal: new AbortController().signal, session, attachments: { readFileStream() { assert.fail('not approved') } } }
  const locate = async source => (await resolvePlan('attachment:' + source, options)).manifest.locator
  const first = await locate(ids[0].slice(0, 8))
  assert.equal(first, await locate('sha256:' + ids[0]))
  assert.notEqual(first, ids[0])
  assert.notEqual(first, await locate(ids[1]))
})

test('explicit highest ignores the 1 GB UI recommendation; exact IDs are not substituted', () => {
  const videos = [{ id: 'dy:high:1080', height: 1080, url: file }, { id: 'dy:orig:2160', height: 2160, size: 2e9, url: file + '1' }]
  const info = { source: 'douyin', awemeId: id, assets: { videos, images: [], audios: [], covers: [] } }
  assert.equal(createDownloadPlan(info, { preset: 'highest' }).video.id, videos[1].id)
  assert.equal(createDownloadPlan(info, { variantId: videos[0].id }).video.id, videos[0].id)
  assert.ok(!JSON.stringify(createDownloadPlan(info, {}).manifest).includes(secret))
})

test('yt-dlp and browser candidate tokens: strict, one-use, expiring, scoped, no auth forwarding or extractor replay', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const active = new AbortController(), lifetime = new AbortController(), session = participant().session
  const sources = sourceGateway({ revision: () => active.signal, lifetime: lifetime.signal })
  const signal = active.signal, input = 'https://www.example.org/work/1', url = `https://cdn.example.org/original.mp4?sig=${secret}`
  const formats = [{ format_id: '1', vcodec: 'h264', acodec: 'aac', width: 1280, height: 720, url, filesize: 10 }]
  const videos = buildYtdlpVariants({ formats })
  const yt = (rows, more) => bindDetails({ source: 'ytdlp', id: '1', webpage: input, videos }, { id: '1', formats: rows, ...more })
  const offer = info => sources.offer({ info }, input, session, signal)
  for (const override of [{url:'https://localhost/raw'}, {has_drm:true}, {protocol:'m3u8'}, {is_preview:true}]) {
    assert.equal(offer(yt([{ ...formats[0], ...override }])), undefined)
  }
  for (const override of [{id:'2'}, {live_status:'is_upcoming'}, {live_status:'post_live'}]) assert.equal(offer(yt(formats, override)), undefined)
  const expired = offer(yt(formats))
  now += 300001
  assert.throws(() => sources.lookup(expired, session), { code: 'NOT_FOUND' })
  const browser = singleVideo => bindDetails({ source: 'browser', webpage: input, videos: [{ url }] }, { singleVideo })
  assert.equal(offer(browser(false)), undefined)
  const data = Buffer.alloc(10)
  for (const info of [yt(formats), browser(true)]) {
    const source = offer(info), methods = []
    assert.match(source, /^probe:/)
    assert.throws(() => sources.lookup(source, { ...session }), { code: 'NOT_FOUND' })
    const genericFetch = async (target, opts) => {
      assert.ok(target === url)
      assert.equal(opts.credentials, 'omit')
      assert.equal(opts.redirect, 'manual')
      assert.ok(!new Headers(opts.headers).has('cookie'))
      methods.push(opts.method)
      return asset(data, 'video/mp4', opts.method)
    }
    const prepared = await resolvePlan(source, { signal, session, sources, genericFetch })
    assert.equal(prepared.manifest.platform, info.source)
    assert.equal(prepared.manifest.locator, createDownloadPlan(info).manifest.locator)
    assert.ok(!JSON.stringify(prepared.manifest).includes(secret))
    assert.deepEqual(methods, ['HEAD'])
    const res = await prepared.plan.items[0].object.open(signal)
    assert.equal((await new Response(res.body).arrayBuffer()).byteLength, 10)
    assert.deepEqual(methods, ['HEAD','GET'])
    assert.throws(() => sources.lookup(source, session), { code: 'NOT_FOUND' })
  }
  const single = offer(yt(formats)), options = { signal, session, sources, genericFetch: async () => asset(data, 'video/mp4','HEAD') }
  const race = await Promise.allSettled([resolvePlan(single, options), resolvePlan(single, options)])
  assert.deepEqual(race.map(r => r.status === 'fulfilled' ? 'ok' : r.reason.code), ['ok', 'NOT_FOUND'])
  const failed = offer(yt(formats))
  await assert.rejects(resolvePlan(failed, { ...options, genericFetch: async () => new Response(null, { status: 403 }) }), { code: 'SOURCE_RESTRICTED' })
  assert.throws(() => sources.lookup(failed, session), { code: 'NOT_FOUND' })
  const expiredInFlight = offer(yt(formats))
  await assert.rejects(resolvePlan(expiredInFlight, { ...options, genericFetch: async () => {
    now += 300001
    return asset(data, 'video/mp4', 'HEAD')
  } }), { code: 'NOT_FOUND' })
  for (const direct of [url, 'https://www.example.org/video.mp4', input + '?token=test']) {
    const fileInfo = bindDetails({ ...browser(true), webpage: direct }, { singleVideo: true })
    assert.equal(sources.offer({ info: fileInfo }, direct, session, signal), undefined)
  }
  const stale = offer(yt(formats))
  active.abort()
  assert.throws(() => sources.lookup(stale, session), { code: 'NOT_FOUND' })
  lifetime.abort()
})

test('Range byte pin: exact total and validator, then a single full If-Match GET', async () => {
  const signal = new AbortController().signal, requests = []
  const data = Buffer.alloc(12), tag = '"v1"'
  const object = await pin({ signal, allowed: publicHost, async fetchImpl(_, opts) {
    requests.push([opts.method, opts.headers.Range, opts.headers['If-Match']])
    if (opts.method === 'HEAD') return new Response(null, { status: 405 })
    if (opts.headers.Range) return new Response(data.subarray(0,1), { status: 206, headers: { 'content-range':'bytes 0-0/12',
      'content-length':'1', 'content-type':'video/mp4', etag:tag } })
    return asset(data,'video/mp4','GET',tag)
  } }, 'https://cdn.example.org/ok', 'video')
  assert.equal(object.bytes, 12)
  await (await object.open(signal)).body.cancel()
  assert.deepEqual(requests, [['HEAD',undefined,undefined],['GET','bytes=0-0',undefined],['GET',undefined,tag]])
})

test('metadata bodies are cancelled; lack of an ETag permits only a whole transfer', async () => {
  let cancelled = 0
  const signal = new AbortController().signal
  for (const range of [true, false]) {
    const plan = pin({ signal, allowed: publicHost, async fetchImpl(_, opts) {
      if (range && opts.method === 'HEAD') return new Response(null, { status: 405 })
      const body = new ReadableStream({ cancel() { cancelled++ } })
      return new Response(body, { headers: { 'content-length':'32768', 'content-type':'video/mp4', ...(range && { etag:'"v1"' }) } })
    } }, 'https://cdn.example.org/file', 'video')
    if (range) await assert.rejects(plan, { code: 'INTEGRITY_FAILED' })
    else assert.equal((await plan).canResume, false)
  }
  assert.equal(cancelled, 2)
})

test('saved MP3 audio uses the trimmed sample clock, not a fabricated movie timeline', { skip: !encoders.includes('libmp3lame') && 'MP3 encoder required' }, async t => {
  const h = await harness(); t.after(h.stop)
  const target = join(root, 'silence.mp3')
  ff(['-f','lavfi','-i','anullsrc=r=44100:cl=mono:d=2','-c:a','libmp3lame',target])
  const audio = await original('sound', 'clip.mp3', await readFile(target))
  const source = await manifest('sound', { version: 'fixture', items: [{ kind: 'audio', ...audio }] })
  const handle = await h.ready(source)
  const row = (await h.page(handle, { fields: ['catalog'] })).catalog.items[0]
  assert.equal(row.analysis.sound.samples, 88200)
  assert.equal(row.kind, 'audio')
  const report = await h.page(handle, { fields: ['levels'], span: [0,1] })
  assert.ok(report.levels.silent && !report.levels.heard)
})

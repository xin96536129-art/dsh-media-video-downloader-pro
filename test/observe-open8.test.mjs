// Registered tools + real local decoders. No resolver, host account, CDN or
// network access outside the in-memory, same-input fixtures below.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync, execFileSync } from 'node:child_process'
import { harness, cleanup, sha, participant } from './observe-harness.mjs'

after(cleanup)
const mediaTools = ['ffmpeg','ffprobe'].every(bin => spawnSync(bin, ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0)
const clip = mediaTools && execFileSync('ffmpeg', ['-v','error','-nostdin','-f','lavfi','-i','testsrc2=size=192x108:r=12:d=1',
  '-c:v','mpeg4','-bf','0','-an','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1'], { windowsHide: true, timeout: 20000 })
const id = '7600123456789123456', source = `https://www.douyin.com/video/${id}`, short = 'https://v.douyin.com/Fixture99/'
const open = { action: 'open', source, delivery: 'task' }
const token = randomUUID(), cdn = `https://v3.douyinvod.com/file?sig=${token}`
const origin = 'https://aweme.snssdk.com/aweme/v1/play/?video_id=original&ratio=720p'
const run = (label, fn) => test(label, { skip: !mediaTools && 'FFmpeg required' }, async t => {
  const h = await harness(), { agent, services, hooks, tool } = h
  t.after(h.stop)
  let turn = 1, seq = 0
  const events = (type, data = {}) => hooks.get('session/event')(agent.session, { type, data, seq: ++seq })
  const next = () => { events('turn/end'); turn++; events('turn/start') }
  agent.session.isOwnSeq = n => n > 0
  const state = { size: clip.length, requests: [], approvals: [], policy: 'ask' }
  services.approval.overrideOf = () => state.policy
  services.approval.request = args => {
    state.approvals.push(args)
    return state.reply?.(args) ?? 'allowed-once'
  }
  const call = async (request, signal = new AbortController().signal) => {
    const callId = randomUUID()
    events('tool/call', { name: tool.name, callId, turn })
    if (state.outerAsk) events('approval/asked', { toolName: tool.name, callId })
    try {
      const result = await tool.execute(request, { agent, signal, callId })
      assert.ok(!JSON.stringify(result).includes(token))
      assert.ok(state.approvals.filter(a => a.callId === callId).length <= 1, 'no second internal prompt in one call')
      return result
    } finally { events('tool/result', { message: { source: { callId } } }) }
  }
  t.mock.method(globalThis, 'fetch', async (raw, opts = {}) => {
    const url = new URL(raw), headers = new Headers(opts.headers), method = opts.method ?? 'GET'
    const range = headers.get('range'), match = headers.get('if-match')
    const request = { host: url.hostname, method, range, match, approvals: state.approvals.length }
    state.requests.push(request)
    if (raw === short) return new Response(null, { status: 302, headers: { Location: source } })
    if (url.hostname === 'ttwid.bytedance.com') return new Response(null)
    if (url.hostname === 'www.iesdouyin.com') {
      const item = { aweme_id: id, desc: 'fixture', video: { width: 192, height: 108, vid: 'original', duration: 1000,
        has_audio: false, play_addr: { url_list: [origin] } } }
      const data = { loaderData: { work: { videoInfoRes: { item_list: [item] } } } }
      return new Response(`<script>window._ROUTER_DATA=${JSON.stringify(data)}</script>`, { headers: { 'content-type': 'text/html' } })
    }
    if (url.hostname === 'aweme.snssdk.com' && url.searchParams.get('ratio') === 'default') {
      return new Response(null, { status: 302, headers: { location: cdn } })
    }
    if (url.href !== cdn) { state.unexpected = true; throw Error('unexpected route') }
    const meta = { 'content-length': String(state.size), 'content-type': 'video/mp4', etag: `"${sha(clip)}"` }
    assert.equal(method, 'GET')
    if (state.noTag) delete meta.etag
    if (state.blocked) return new Response(null, { status: 403 })
    if (range) return new Response(clip.subarray(0, 1), { status: 206, headers: { ...meta, 'content-length': '1',
      'content-range': `bytes 0-0/${state.size}`, ...(state.invalid && { etag: '"abc", "def"' }) } })
    if (state.changed) return new Response(token, { status: 412 })
    return new Response(clip, { headers: meta })
  })
  await fn({ ...h, call, state, next, events })
  assert.equal(state.unexpected, undefined)
  assert.equal(new Set(state.approvals.map(a => a.callId)).size, state.approvals.length)
  assert.ok(!JSON.stringify(state.approvals.map(a => a.reason)).includes(token))
})

run('one denial, no traffic; parallel open, mode switch, probe and link aliases cannot defeat it', async ({ call, state, next, lens, jobs }) => {
  const gate = Promise.withResolvers(), arrived = Promise.withResolvers()
  state.reply = () => { arrived.resolve(); return state.approvals.length === 1 ? gate.promise : 'rejected' }
  const one = call(open)
  await Promise.race([arrived.promise, one])
  try { assert.equal((await call(open)).code, 'NOT_READY') }
  finally { gate.resolve('rejected') }
  const refused = await one
  assert.equal(refused.code, 'APPROVAL_REJECTED')
  assert.match(refused.message, /停在审批.*预检 0 ms（0 请求）/)
  for (const url of [source, source + '/', `https://www.iesdouyin.com/share/video/${id}/`]) {
    assert.equal((await call({ ...open, source: url, delivery: 'page' })).code, refused.code)
    assert.match((await lens({ action: 'probe', url })).message, /未重新解析/)
  }
  assert.deepEqual([state.approvals.length, state.requests.length, jobs.size], [1,0,0])
  next(); state.reply = () => 'cancelled'
  assert.equal((await call(open)).code, 'APPROVAL_CANCELLED')
  assert.deepEqual([state.approvals.length, state.requests.length], [2,0])
  next(); state.policy = 'never'
  assert.equal((await call(open)).code, 'APPROVAL_REJECTED')
  next()
  assert.equal((await call({ ...open, delivery:'page' })).code, 'APPROVAL_REJECTED')
  assert.deepEqual([state.approvals.length, state.requests.length], [2,0])
})

run('an outer tool approval neither authorizes media nor causes a second prompt in that call', async ({ state, call, jobs, next }) => {
  state.outerAsk = true
  const stopped = await call(open)
  assert.equal(stopped.code, 'MEDIA_APPROVAL_REQUIRED')
  assert.match(stopped.message, /不再发第二次审批/)
  assert.deepEqual([state.approvals.length, state.requests.length, jobs.size], [0,0,0])
  next(); state.outerAsk = false
  const first = await call({ ...open, delivery: 'page' })
  assert.equal((await jobs.get(first.jobId).done).status, 'completed')
  state.outerAsk = true
  const page = await call({ action:'read', id:first.jobId, view:{ fields:['frames'], at:[0] } })
  assert.equal(page.code, 'MEDIA_APPROVAL_REQUIRED')
  assert.equal(page.images, undefined)
  assert.equal(state.approvals.length, 1)
})

run('one untagged probe → real full scan → original recall, without a new decision or a reparse', async h => {
  const { state, call, jobs } = h
  state.noTag = true
  const result = await call({ ...open, source: short })
  assert.ok(result.ok, result.message)
  assert.match(result.message, /审批 \d+ ms、准备 \d+ ms、预检 \d+ ms（5 请求）/)
  const other = await call({ ...open, delivery: 'page' })
  assert.equal(other.jobId, result.jobId)
  assert.match((await h.lens({ action:'probe', url:source })).message, /原任务.*未重新解析/)
  const job = await jobs.get(result.jobId).done
  assert.equal(job.status, 'completed', job.detail)
  const { mediaId, elapsedMs } = JSON.parse(job.result)
  assert.deepEqual(Object.keys(elapsedMs), ['approval','setup','preflight','stage','inspect','analyzeAndVerify','indexWrite','job'])
  assert.ok(Object.values(elapsedMs).every(n => Number.isSafeInteger(n) && n >= 0))
  const read = view => call({ action: 'read', id: mediaId, view })
  const catalog = JSON.parse((await read({ fields: ['catalog'] })).message.split('\n')[1]).catalog
  assert.equal(catalog.items[0].analysis.video.decoded, 12)
  assert.equal(catalog.items[0].analysis.video.pairs, 11)
  assert.ok(result.message.includes(catalog.manifestVersion))
  const frame = await read({ at: [0.8], clean: true })
  assert.equal(frame.images.length, 1)
  assert.equal((await call(open)).jobId, result.jobId)
  assert.match((await h.lens({ action:'probe', url:short })).message, /原任务.*未重新解析/)
  assert.deepEqual(state.requests.filter(r => r.host === 'v3.douyinvod.com').map(r => [r.method, r.range, r.match]),
    [['GET','bytes=0-0',null],['GET',null,null]])
  assert.ok(state.requests.every(r => r.approvals === 1))
  assert.deepEqual([state.approvals.length, state.requests.length, jobs.size], [1,6,1])
  await call({ action: 'release', id: mediaId })
  assert.equal((await call(open)).code, 'NOT_FOUND')
})

run('field-specific diagnostics and request counts survive a failed repair, aliases and repeated calls', async ({ state, call, next, jobs, lens }) => {
  state.invalid = true
  const failed = await call({ ...open, source: short })
  assert.equal(failed.code, 'INTEGRITY_FAILED', failed.message)
  for (const part of ['206','GET','ETag','5 请求','未创建任务']) assert.ok(failed.message.includes(part), failed.message)
  assert.equal((await call(open)).code, failed.code)
  assert.match((await lens({ action: 'probe', url: source })).message, /未重新解析/)
  assert.deepEqual([state.approvals.length, state.requests.length, jobs.size], [1,5,0])
  next(); state.blocked = true
  const blocked = await call(open)
  assert.equal(blocked.code, 'SOURCE_RESTRICTED')
  assert.match(blocked.message, /403.*4 请求/)
  assert.deepEqual([state.approvals.length, state.requests.length, jobs.size], [2,9,0])
})

run('dynamic admission: 1703.8 MiB enters transfer once; reject a changed edition', async ({ state, call, jobs, lens }) => {
  state.size = Math.floor(1703.8 * 1024 ** 2)
  state.changed = true
  const result = await call(open)
  assert.ok(result.ok, result.message)
  assert.match(result.message, /1703\.8 MiB/)
  assert.match((await jobs.get(result.jobId).done).detail, /VERSION_CHANGED.*412.*FETCHING/)
  assert.match((await lens({ action:'probe', url:source })).message, /原任务.*未重新解析/)
  assert.deepEqual([state.approvals.length, state.requests.length, jobs.size], [1,5,1])
  assert.equal(state.requests.at(-1).match, `"${sha(clip)}"`)
})

import { harness, cleanup, root } from './observe-harness.mjs'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { Socket } from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { randomUUID } from 'node:crypto'

const { downloadStream } = await import('../lib/engines/native-transfer.mjs')
const { failureDetail } = await import('../lib/observe/store.mjs')
const { universalProbe } = await import('../lib/probe.mjs')
const { sourceIssue, sourceRequest } = await import('../lib/sources/request.mjs')
const { listJobs } = await import('../lib/jobs.mjs')
const decoder = ['ffmpeg', 'ffprobe'].every(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status === 0)
const b = 'https://www.bilibili.com/video/BV' + '3'.repeat(10), short = 'https://b23.tv/LocalFixture'
const d = 'https://v.douyin.com/LocalFixture/', id = '7'.repeat(19), direct = 'https://www.douyin.com/video/' + id
const x = 'https://xhslink.com/a/LocalFixture', secret = randomUUID()
const note = 'https://www.xiaohongshu.com/explore/' + 'a'.repeat(24)
const privateText = `private-${secret} https://example.invalid/?sig=${secret} Cookie: ${secret}`
const clean = result => assert.doesNotMatch(JSON.stringify(result), new RegExp(`${secret}|https?:|Cookie:|Authorization:|xsec_token|下架|已删除|登录失效|完整性`, 'i'))
const active = new AbortController().signal
after(cleanup)

// A change in fallback policy must fail this suite, not contact an extractor.
function offline(t) {
  const spawn = ChildProcess.prototype.spawn, exists = fs.existsSync, denied = []
  t.mock.method(Socket.prototype, 'connect', () => { denied.push('socket'); throw Error('offline') })
  t.mock.method(ChildProcess.prototype, 'spawn', function (opts) {
    if (!/(?:^|[\\/])(?:ffmpeg|ffprobe|where|which)(?:\.exe)?$/i.test(opts.file) || /https?:/i.test(opts.args.join(' '))) {
      denied.push('extractor'); throw Error('offline')
    }
    return spawn.call(this, opts)
  })
  // Model a host without the optional desktop fallback. Its success after a
  // mobile 404 is covered independently by browser-session.test.mjs.
  const stub = t.mock.method(fs, 'existsSync', file => !/(?:msedge|chrome)\.exe$/i.test(String(file)) && exists(file))
  syncBuiltinESMExports()
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); assert.deepEqual(denied, []) })
}

const timeout = () => new DOMException(privateText, 'TimeoutError')
const failures = [[403, /HTTP 403.*受限/], [404, /HTTP 404.*核对/], [503, /HTTP 503.*稍后重试/], ['timeout', /超时.*重试/]]
for (const [name, sources] of [
  ['original twelve', [[d, '短链解析'], [b, '作品清单'], [x, '短链解析']]],
  ['short, explicit part and details', [[short, '短链解析'], [b + '?p=2', '作品清单'], [direct, '作品详情'], [x, '作品详情']]],
]) test(`open, download and probe: ${name} have the same safe request diagnosis`, { skip: !decoder }, async t => {
  offline(t)
  const h = await harness()
  t.after(h.stop)
  let current, status, calls = 0, discarded = 0
  t.mock.method(globalThis, 'fetch', async raw => {
    if (new URL(raw).hostname === 'ttwid.bytedance.com') return new Response(null)
    if (raw === x && current === '作品详情') return Response.redirect(note + '?xsec_token=' + secret)
    calls++
    if (status === 'timeout') throw timeout()
    return new Response(new ReadableStream({ cancel() { discarded++ } }), {
      status, statusText: secret, headers: { Location: note, 'X-Test': secret },
    })
  })
  for (const [source, stage] of sources) for (const [input, expected] of failures) {
    status = input; current = stage; calls = discarded = 0
    const seen = await h.call({ action: 'open', source })
    assert.equal(seen.code, input === 403 ? 'SOURCE_RESTRICTED' : 'SOURCE_UNAVAILABLE')
    const before = h.approvals.length
    const saved = await h.lens({ action: 'download', url: source })
    const probe = await h.lens({ action: 'probe', url: source })
    for (const result of [seen, saved, probe]) {
      clean(result)
      assert.ok(!result.ok && !result.jobId && !result.mediaId && !result.observeSource && !result.images)
      assert.ok(result.message.includes(stage), result.message)
      assert.match(result.message, expected)
    }
    assert.ok(saved.message.endsWith(seen.message.split(' · ')[1]))
    assert.equal(saved.message, probe.message)
    assert.equal(calls, 3)
    assert.equal(discarded, input === 'timeout' ? 0 : 3)
    assert.equal(before, h.approvals.length)
  }
  assert.deepEqual([h.jobs.size, h.saved.size, listJobs().length, h.approvals.length], [0, 0, 0, sources.length * 4])
})

test('unknown is not evidence of denial; private responses, cause and forged diagnostics never cross either boundary', { skip: !decoder }, async t => {
  offline(t)
  const h = await harness()
  t.after(h.stop)
  const forged = Object.assign(Error(privateText), { code: 'SOURCE_UNAVAILABLE', diagnostic: { stage: secret }, detail: secret, status: 403 })
  assert.equal(failureDetail(forged), 'SOURCE_UNAVAILABLE')
  const branded = sourceIssue('manifest', 'invalid')
  branded.message = secret
  clean(failureDetail(branded))
  let reply
  t.mock.method(globalThis, 'fetch', async () => reply())
  for (const [make, expected] of [
    [() => { throw forged }, /原因未确认/],
    [() => { throw { get code() { throw Error(privateText) } } }, /原因未确认/],
    [() => { throw Object.assign(Error(privateText), { code: 'SOURCE_RESTRICTED' }) }, /原因未确认/],
    [() => new Response(new ReadableStream({ start(c) { c.error({ code:'BUDGET_EXCEEDED', message:privateText }) } })), /原因未确认/],
    [() => { throw Error(privateText, { cause: { code: 'ECONNRESET' } }) }, /连接失败或中断/],
    [() => { throw Error(privateText, { cause: { code: 'ENOTFOUND' } }) }, /域名解析失败/],
    [() => { throw Error(privateText, { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }) }, /超时/],
    [() => new Response(new ReadableStream({ start(c) { c.error(timeout()) } })), /超时/],
    [() => new Response(privateText), /可识别/],
    [() => Response.json({ code: 999, message: privateText }), /可识别/],
    [() => Response.json({ code: -403, message: privateText }), /受限/],
    [() => new Response(privateText, { status: 429 }), /429.*频繁/],
  ]) {
    reply = make
    for (const result of [await h.call({ action: 'open', source: b }), await h.lens({ action: 'download', url: b })]) {
      clean(result); assert.match(result.message, /作品清单/); assert.match(result.message, expected)
      assert.ok(!result.ok && !result.jobId)
    }
  }
})

test('invalid redirect and unrecognized provider failures stay distinct from an explicit access limit', { skip: !decoder }, async t => {
  offline(t)
  const h = await harness()
  t.after(h.stop)
  let reply
  t.mock.method(globalThis, 'fetch', async raw => {
    if (new URL(raw).hostname === 'ttwid.bytedance.com') return new Response(null)
    return reply()
  })
  for (const [source, data, expected] of [[d, null, /短链解析.*跳转/], [direct, { need_login:true }, /受限/],
    [direct, { item_list:[], status_code:'bad', message:secret }, /作品详情.*可识别/]]) {
    reply = () => !data ? new Response(null, { status:302, headers:{ location:'https://[' + secret } }) :
      new Response(`<script>window._ROUTER_DATA = ${JSON.stringify({ loaderData:{ work:{ videoInfoRes:data } } })}</script>`, { headers:{ 'content-type':'text/html' } })
    for (const result of [await h.call({ action:'open', source }), await h.lens({ action:'download', url:source })]) {
      clean(result); assert.match(result.message, expected); assert.ok(!result.ok && !result.jobId)
    }
  }
  const badToken = await h.lens({ action:'download', url:note + '?xsec_token=%F0' })
  clean(badToken); assert.match(badToken.message, /链接/)
  assert.equal(h.jobs.size, 0)
})

test('unknown XHS errors stop both entrances but only explicit denials are access restrictions', { skip: !decoder }, async t => {
  offline(t)
  const h = await harness()
  t.after(h.stop)
  let state, calls = 0
  const url = note + '?xsec_token=' + secret
  t.mock.method(globalThis, 'fetch', async raw => {
    if (raw === x) return Response.redirect(url)
    calls++
    return new Response(`<script>window.__INITIAL_STATE__ = ${JSON.stringify(state)}</script>`, { headers:{ 'content-type':'text/html' } })
  })
  for (const [wrapper, restricted] of [
    [{ error:'unavailable' }, false], [{ error:{ message:privateText } }, false],
    [{ error:'denied' }, true], [{ error:{ code:'FORBIDDEN' } }, true],
    [{ error:true, isPreview:true }, true], [{ error:privateText, data:{ noteData:{ canRead:false } } }, true],
  ]) {
    state = { noteData:wrapper }; calls = 0
    const opened = await h.call({ action:'open', source:x })
    const saved = await h.lens({ action:'download', url:x })
    assert.equal(opened.code, restricted ? 'SOURCE_RESTRICTED' : 'SOURCE_UNAVAILABLE')
    for (const result of [opened, saved]) {
      clean(result); assert.ok(!result.ok && !result.jobId && !result.observeSource)
      assert.match(result.message, restricted ? /作品详情.*受限/ : /作品详情.*原因未确认/)
    }
    assert.equal(calls, 2)
  }
  assert.deepEqual([h.jobs.size, h.saved.size, listJobs().length], [0,0,0])
})

test('caller cancellation during metadata stops the in-flight request, not a timeout or a fallback', { skip: !decoder }, async t => {
  offline(t)
  const h = await harness()
  t.after(h.stop)
  let control, aborted
  t.mock.method(globalThis, 'fetch', async (raw, { signal }) => {
    if (new URL(raw).hostname === 'ttwid.bytedance.com') return new Response(null)
    control.abort(Error(privateText)); aborted = signal.aborted
    throw timeout()
  })
  for (const source of [b, short, d, x]) for (const observer of [true, false]) {
    control = new AbortController(); aborted = false
    const result = observer ? await h.call({ action: 'open', source }, h.agent, control.signal)
      : await universalProbe(source, control.signal, { prepareProbe: async () => ({}) })
    assert.ok(aborted && !result.ok && !result.jobId); clean(result); assert.match(result.message, /已取消/)
  }
})

test('original preflight denial or outage never hands off a lower variant', { skip: !decoder }, async t => {
  offline(t)
  const h = await harness()
  t.after(h.stop)
  const media = 'https://aweme.snssdk.com/aweme/v1/play/?video_id=test&ratio=720p'
  const item = { aweme_id: id, video: { width: 1920, height: 1080, play_addr: { url_list: [media] } } }
  const data = { loaderData: { work: { videoInfoRes: { item_list: [item] } } } }
  const calls = []
  let status
  t.mock.method(globalThis, 'fetch', async (raw, opts) => {
    const url = new URL(raw)
    if (url.hostname === 'ttwid.bytedance.com') return new Response(null)
    if (url.hostname === 'www.iesdouyin.com') return new Response(`<script>window._ROUTER_DATA=${JSON.stringify(data)}</script>`, { headers: { 'Content-Type': 'text/html' } })
    calls.push([url.searchParams.get('ratio'), opts.method ?? 'GET', opts.headers.Range])
    return new Response(null, { status })
  })
  for (status of [403, 503]) {
    for (const result of [await h.call({ action:'open', source:direct }), await h.lens({ action:'download', url:direct })]) {
      assert.ok(!result.ok && !result.jobId); assert.match(result.message, new RegExp(`媒体预检.*HTTP ${status}`))
    }
    assert.deepEqual(calls.splice(0), [['default','GET','bytes=0-0'], ['default','GET','bytes=0-0']])
  }
})

test('save: a failed or interrupted body keeps the previous output and no raw cause; only the same track can recover', async t => {
  offline(t)
  const first = 'https://cdn.invalid/a', second = 'https://cdn.invalid/b', target = join(root, 'previous')
  fs.writeFileSync(target, 'previous')
  let calls = 0, fault
  t.mock.method(globalThis, 'fetch', async url => {
    calls++
    if (url === second) return new Response('complete')
    if (typeof fault === 'number') return new Response(privateText, { status: fault })
    return new Response(new ReadableStream({ start(c) { c.error(fault) } }))
  })
  const save = (...urls) => downloadStream(urls, target, {}, null, active)
  for (const [reason, message] of [[timeout(), /超时/], [Error(privateText), /原因未确认/], [{ code:'INTEGRITY_FAILED' }, /原因未确认/],
    [{ get code() { throw Error(privateText) } }, /原因未确认/], [403, /403.*受限/], [429, /429.*频繁/], [412, /412.*条件/]]) {
    fault = reason; calls = 0
    await assert.rejects(typeof fault === 'number' ? save(first, second) : save(first), error => {
      clean(error.message); assert.match(error.message, /原件传输/); assert.match(error.message, message); return true
    })
    assert.equal(calls, 1); assert.equal(fs.readFileSync(target, 'utf8'), 'previous')
    assert.ok(!fs.readdirSync(root).some(file => file.endsWith('.part')))
  }
  fault = 503; calls = 0
  await save(first, second)
  assert.equal(calls, 2); assert.equal(fs.readFileSync(target, 'utf8'), 'complete')
  await assert.rejects(sourceRequest('transfer', first, { signal: active, headers: new Headers({ 'if-match': '"one"' }) },
    { fetchImpl: async () => new Response(null, { status: 412 }) }), { code: 'VERSION_CHANGED' })
})

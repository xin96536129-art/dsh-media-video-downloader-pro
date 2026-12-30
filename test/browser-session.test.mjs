import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, beforeEach, test } from 'node:test'

const temp = fs.mkdtempSync(join(tmpdir(), 'vlens-browser-test-'))
Object.assign(process.env, {
  DSH_HOME: join(temp, 'home'), VLENS_WORK_DIR: join(temp, 'work'),
  TEMP: temp, TMP: temp, TMPDIR: temp, DSH_MEDIA_BROWSER: process.execPath,
})
const legacy = join(process.env.DSH_HOME, 'video-lens', 'browser-profile')
fs.mkdirSync(legacy, { recursive: true })
fs.writeFileSync(join(legacy, 'keep'), 'untouched')
const noteId = 'a'.repeat(24)
const xhsUrl = 'https://www.xiaohongshu.com/explore/' + noteId
const generic = { url: 'https://example.invalid/watch', timeoutMs: 250 }
const sessions = []
let scenario
beforeEach(() => { sessions.length = 0; scenario = { connections: [] } })

// 本脚本独占进程。导入引擎前替换启动、强制回收、HTTP 和 WebSocket，绝不调用本机浏览器。
const exists = fs.existsSync
fs.existsSync = file => String(file).endsWith('msedge.exe') || exists(file)
childProcess.spawn = (exe, args, options) => {
  const profile = args.find(s => s.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
  assert.equal(dirname(profile), temp)
  assert.deepEqual(fs.readdirSync(profile), [])
  if (process.platform !== 'win32') assert.equal(fs.statSync(profile).mode & 0o077, 0)
  const child = Object.assign(new EventEmitter(), { pid: 1_900_000_000 + sessions.length, exitCode: null, signalCode: null })
  const exit = () => { child.exitCode = 0; child.emit('exit', 0) }
  const port = 43000 + sessions.length
  const path = '/devtools/browser/00000000-0000-4000-8000-' + String(port).padStart(12, '0')
  const s = { child, exit, args, options, profile, endpoint: `ws://127.0.0.1:${port}${path}`, calls: [] }
  sessions.push(s)
  child.kill = () => { s.forced = true; exit(); return true }
  if (scenario.spawn === 'throw') throw new Error('spawn failed')
  if (scenario.spawn === 'error') {
    child.pid = undefined
    queueMicrotask(() => child.emit('error', new Error('launch failed')))
  } else if (scenario.spawn === 'exit') queueMicrotask(exit)
  else if (scenario.spawn !== 'hang') fs.writeFileSync(join(profile, 'DevToolsActivePort'), scenario.endpoint ?? `${port}\r\n${path}`)
  return child
}
childProcess.execFile = (exe, args, options, cb) => {
  assert.match(exe, /taskkill/i)
  const s = sessions.find(s => s.child.pid && args.includes(String(s.child.pid)))
  assert.ok(s && s.child.exitCode === null)
  s.child.kill()
  cb(null)
}
childProcess.spawnSync = () => assert.fail('unexpected synchronous process')
syncBuiltinESMExports()
globalThis.fetch = async () => assert.fail('unexpected HTTP request')
globalThis.WebSocket = class extends EventTarget {
  constructor(url) {
    super()
    scenario.connections.push(url)
    this.s = sessions.find(s => s.endpoint === url)
    assert.ok(this.s, 'only the browser endpoint from this launch is allowed')
    this.s.socket = this
    this.readyState = 0
    queueMicrotask(() => {
      if (scenario.connect) return scenario.connect(this)
      this.readyState = 1
      this.dispatchEvent(new Event('open'))
    })
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  message(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })) }
  send(text) {
    const msg = JSON.parse(text)
    const { id, method, sessionId } = msg
    this.s.calls.push(msg)
    if (method === 'Browser.close') return this.s.exit()
    if (scenario.intercept?.(msg, this)) return
    let result = {}
    if (method === 'Target.getTargets') result = { targetInfos: [{ type: 'page', url: 'about:blank', targetId: 'page' }] }
    else if (method === 'Target.attachToTarget') {
      assert.deepEqual(msg.params, { targetId: 'page', flatten: true })
      result = { sessionId: 'session' }
    } else {
      assert.equal(sessionId, 'session')
      if (method === 'Page.navigate') {
        this.message({ sessionId, method: 'Network.responseReceived', params: { requestId: '1', response: { url: generic.url, mimeType: 'application/json' } } })
        this.message({ sessionId, method: 'Network.loadingFinished', params: { requestId: '1' } })
      }
      if (method === 'Network.getResponseBody') result = { body: '{"play_addr":"sample"}' }
      if (method === 'Runtime.evaluate') result = { result: { value: msg.params.expression.includes('noteDetailMap')
        ? { ready: true, note: { noteId, title: 'note', imageList: [{ url: 'https://sns-img-qc.xhscdn.com/browser-fixture-pic' }] } }
        : JSON.stringify({ title: 'page', vids: ['https://example.invalid/media'] }) } }
    }
    this.message({ id, result, sessionId })
  }
}
const { capturePage } = await import('../lib/engines/grabber/browser.js')
const { xhsProbe } = await import('../lib/engines/xhs.mjs')
after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }))

function cleaned(count) {
  assert.equal(sessions.length, count)
  for (const s of sessions) {
    assert.equal(exists(s.profile), false)
    if (s.socket) assert.equal(s.socket.readyState, 3)
    if (s.child.pid && scenario.spawn !== 'throw') assert.equal(s.child.exitCode, 0)
  }
  assert.equal(fs.readFileSync(join(legacy, 'keep'), 'utf8'), 'untouched')
}

test('并发无头抓取和小红书可见窗口：新建独立沙箱配置，只接本次回环端点，保留解析结果', async () => {
  const [page, note] = await Promise.all([capturePage(generic), xhsProbe(xhsUrl)])
  assert.equal(page.ok, true)
  assert.equal(page.title, 'page')
  assert.equal(page.json.length, 1)
  assert.deepEqual(page.videos, ['https://example.invalid/media'])
  assert.equal(note.title, 'note')
  assert.equal(note.images.length, 1)
  assert.equal(note.images[0].url, 'https://sns-img-qc.xhscdn.com/browser-fixture-pic')
  cleaned(2)
  assert.notEqual(sessions[0].profile, sessions[1].profile)
  for (const { args, options, calls, forced } of sessions) {
    assert.ok(args.includes('--remote-debugging-address=127.0.0.1'))
    assert.ok(args.includes('--remote-debugging-port=0'))
    assert.ok(!args.some(a => /^--(?:no-sandbox|remote-allow-origins)/.test(a)))
    assert.ok(args.includes('about:blank') && !args.some(a => a.includes('https:')))
    const headless = args.includes('--headless=new')
    assert.equal(options.windowsHide, headless)
    assert.equal(calls.find(c => c.method === 'Page.navigate').params.url, headless ? generic.url : xhsUrl)
    assert.equal(calls.at(-1).method, 'Browser.close')
    assert.ok(!forced)
  }
})

test('小红书分享页失败后保留桌面兜底，分享参数不进入进程命令行', async t => {
  const url = xhsUrl + '?xsec_token=offline'
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }))
  assert.equal((await xhsProbe(url)).noteId, noteId)
  cleaned(1)
  assert.ok(!sessions[0].args.some(arg => arg.includes('xsec_token=')))
  assert.equal(sessions[0].calls.find(c => c.method === 'Page.navigate').params.url, url)
})

test('小红书移动状态允许等号前后空白，权限拒绝或无法核实的重复状态不能触发桌面兜底', async t => {
  const url = xhsUrl + '?xsec_token=offline'
  const script = row => `<script>window.__INITIAL_STATE__ = ${JSON.stringify({noteData:{data:{noteData:{noteId},...row}}})};</script>`
  let body
  t.mock.method(globalThis, 'fetch', async () => new Response(body))
  body = script({ isPreview:true })
  await assert.rejects(xhsProbe(url), { code:'SOURCE_RESTRICTED' })
  body = script({}) + script({ isPreview:true })
  await assert.rejects(xhsProbe(url), { code:'INTEGRITY_FAILED' })
  cleaned(0)
})

test('小红书移动页请求取消后不启动桌面兜底', async t => {
  const controller = new AbortController()
  let canceled = false
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    controller.abort()
    canceled = options.signal.aborted
    options.signal.throwIfAborted()
  })
  await assert.rejects(xhsProbe(xhsUrl + '?xsec_token=offline', { signal: controller.signal }), { name: 'AbortError' })
  assert.ok(canceled)
  cleaned(0)
})

test('没有空白页时新建页面，不选择任意已有标签页', async () => {
  scenario.intercept = ({ method, id, params }, ws) => {
    if (method === 'Target.getTargets') {
      ws.message({ id, result: { targetInfos: [{ type: 'page', url: 'https://example.invalid/', targetId: 'other' }] } })
    } else if (method === 'Target.createTarget') {
      assert.equal(params.url, 'about:blank')
      ws.message({ id, result: { targetId: 'page' } })
    } else return false
    return true
  }
  assert.equal((await xhsProbe(xhsUrl)).title, 'note')
  cleaned(1)
})

for (const spawn of ['throw', 'error', 'exit', 'hang']) {
  test(`启动失败 ${spawn}：回收临时目录，不连接任何旧会话`, async () => {
    scenario.spawn = spawn
    const result = await capturePage({ ...generic, timeoutMs: 30 })
    assert.equal(result.ok, false)
    cleaned(1)
    assert.deepEqual(scenario.connections, [])
    assert.equal(!!sessions[0].forced, spawn === 'hang')
  })
}

test('调试文件不能指定外部地址或重用任意页面地址', async () => {
  scenario.endpoint = '43000\nws://example.invalid/devtools/browser/fake'
  assert.equal((await capturePage({ ...generic, timeoutMs: 30 })).ok, false)
  cleaned(1)
  assert.deepEqual(scenario.connections, [])
  assert.ok(sessions[0].forced)
})

test('已取消不启动；握手取消也必须回收窗口和目录', async () => {
  const signal = AbortSignal.abort()
  assert.equal((await capturePage({ ...generic, signal })).ok, false)
  await assert.rejects(xhsProbe(xhsUrl, { signal }), { name: 'AbortError' })
  cleaned(0)
  const controller = new AbortController()
  scenario.connect = () => controller.abort()
  assert.equal((await capturePage({ ...generic, signal: controller.signal })).error, '已取消')
  cleaned(1)
})

test('两条路径在 CDP 请求未返回时取消：立即结束，不把取消当成解析成功', async () => {
  const controller = new AbortController()
  const signal = controller.signal
  scenario.intercept = ({ method }) => {
    if (method !== 'Page.navigate') return false
    if (sessions.every(s => s.calls.some(c => c.method === method)) && sessions.length === 2) controller.abort()
    return true
  }
  const [page] = await Promise.all([
    capturePage({ ...generic, signal }), assert.rejects(xhsProbe(xhsUrl, { signal }), { name: 'AbortError' }),
  ])
  assert.deepEqual(page, { ok: false, error: '已取消' })
  cleaned(2)
})

test('小红书窗口意外断开和页面导航失败：抛错并回收，不遗留 CDP 定时器', async () => {
  scenario.intercept = ({ method }, ws) => {
    if (method !== 'Runtime.evaluate') return false
    ws.close()
    return true
  }
  await assert.rejects(xhsProbe(xhsUrl))
  scenario.intercept = ({ method, id }, ws) => {
    if (method !== 'Page.navigate') return false
    ws.message({ id, error: { message: 'navigation error' } })
    return true
  }
  assert.equal((await capturePage(generic)).ok, false)
  cleaned(2)
})

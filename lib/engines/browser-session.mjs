/** 一次解析独占一个浏览器、一个临时资料目录和一条回环 CDP 连接。 */
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// 由 Chromium 原子分配端口；只用本次新目录内的端口和浏览器 UUID，不扫描端口或信任 /json/list 中的 URL。
async function endpoint(profile, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  do {
    signal.throwIfAborted()
    let data
    try { data = await readFile(join(profile, 'DevToolsActivePort'), 'utf8') } catch (err) {
      if (err.code !== 'ENOENT') throw new Error('无法读取浏览器调试端口')
    }
    const match = /^([1-9]\d{0,4})\r?\n(\/devtools\/browser\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.exec(data?.trim())
    if (match && Number(match[1]) <= 65535) return `ws://127.0.0.1:${match[1]}${match[2]}`
    await sleep(100, null, { signal })
  } while (Date.now() < deadline)
  throw new Error('浏览器没有在预期时间内就绪')
}

async function attachPage(ws, signal, lifetime) {
  const pending = new Map()
  let seq = 0, sessionId, listener
  signal.addEventListener('abort', () => {
    for (const request of pending.values()) request.reject(signal.reason)
  }, { once: true })
  ws.addEventListener('message', event => {
    let msg
    try { msg = JSON.parse(event.data) } catch { return }
    if (msg?.id) {
      const request = pending.get(msg.id)
      if (msg.error) request?.reject(new Error('CDP 调用失败'))
      else request?.resolve(msg.result)
    } else if (sessionId && msg?.method === 'Target.detachedFromTarget' && msg.params?.sessionId === sessionId) {
      lifetime.abort(new Error('浏览器页面已关闭'))
    } else if (sessionId && msg?.sessionId === sessionId && msg.method) listener?.(msg)
  })
  const send = async (method, params = {}, timeoutMs = 15000) => {
    signal.throwIfAborted()
    const id = ++seq
    const request = Promise.withResolvers()
    pending.set(id, request)
    const timer = setTimeout(() => request.reject(new Error('CDP 超时：' + method)), timeoutMs)
    try {
      ws.send(JSON.stringify({ id, method, params, sessionId }))
      return await request.promise
    } finally {
      clearTimeout(timer)
      pending.delete(id)
    }
  }

  const { targetInfos } = await send('Target.getTargets')
  const page = targetInfos.find(t => t.type === 'page' && t.url === 'about:blank')
    ?? await send('Target.createTarget', { url: 'about:blank' })
  const attached = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true })
  if (!attached.sessionId) throw new Error('无法连接浏览器页面')
  sessionId = attached.sessionId
  return { send, on(fn) { listener = fn } }
}

async function stopBrowser(child, ws) {
  const alive = () => child?.pid && child.exitCode === null && child.signalCode === null
  const wait = async () => {
    if (alive()) await once(child, 'exit', { signal: AbortSignal.timeout(1000) }).catch(() => {})
  }
  // 优先让浏览器自己退出（包括子进程），仅对本次仍在运行的进程强制收尾。
  if (alive() && ws?.readyState === 1) {
    try {
      ws.send(JSON.stringify({ id: 0, method: 'Browser.close' }))
      await wait()
    } catch { /* 连接可能已断开 */ }
  }
  try { ws?.close() } catch { /* 已断开 */ }
  if (!alive()) return
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    await new Promise(done => execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 2000 }, done)).catch(() => {})
  }
  if (alive()) {
    try { child.kill('SIGKILL') } catch { /* 进程可能已经退出 */ }
    await wait()
  }
}

export async function withBrowserPage({ executable, headless = true, userAgent, timeoutMs = 20000, signal }, run) {
  const lifetime = new AbortController()
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  active.throwIfAborted()
  const profile = await mkdtemp(resolve(tmpdir(), 'vlens-browser-'))
    .catch(() => { throw new Error('无法创建浏览器临时目录') })
  let child, ws, result
  try {
    active.throwIfAborted()
    const args = [
      `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      '--no-first-run', '--no-default-browser-check',
      ...(headless ? ['--headless=new', '--disable-gpu', '--disable-dev-shm-usage',
        '--disable-background-timer-throttling', '--mute-audio', '--hide-scrollbars', '--window-size=1280,900'] : ['--new-window']),
      ...(userAgent ? [`--user-agent=${userAgent}`] : []), 'about:blank',
    ]
    try { child = spawn(executable, args, { stdio: 'ignore', windowsHide: headless }) } catch {
      throw new Error('浏览器启动失败')
    }
    child.on('error', () => lifetime.abort(new Error('浏览器启动失败')))
    child.once('exit', () => lifetime.abort(new Error('浏览器已退出')))
    const url = await endpoint(profile, timeoutMs, active)
    active.throwIfAborted()
    ws = new WebSocket(url)
    const disconnect = () => lifetime.abort(new Error('浏览器调试连接已断开'))
    ws.addEventListener('error', disconnect)
    ws.addEventListener('close', disconnect)
    await once(ws, 'open', { signal: AbortSignal.any([active, AbortSignal.timeout(8000)]) })
      .catch(() => { throw new Error('浏览器调试连接超时') })
    const cdp = await attachPage(ws, active, lifetime)
    result = await run(cdp, active)
    active.throwIfAborted()
  } catch (err) {
    active.throwIfAborted()
    throw err
  } finally {
    lifetime.abort()
    await stopBrowser(child, ws).catch(() => { console.warn('未能确认本次浏览器已退出') })
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {
      console.warn('未能完整清除本次浏览器临时资料目录')
    })
  }
  signal?.throwIfAborted()
  return result
}

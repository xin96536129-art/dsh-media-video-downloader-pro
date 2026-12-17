/**
 * 无头浏览器抓取（Chrome DevTools Protocol，零依赖）。
 *
 * 为什么要浏览器：抖音 / 小红书这类站点把播放地址放在带签名参数的接口里，
 * 纯 HTTP 拿到的 HTML 只是个空壳（`_ROUTER_DATA` 里只剩页面参数）。用本机
 * Chrome/Edge 打开真实页面，页面自己会带上合法签名去请求接口，我们只要
 * 在旁边把它们吐出来的 JSON 收下来即可。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { sleep } from './http.js'

const WIN_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
]

const POSIX_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
]

const SIGNAL =
  /play_addr|aweme_id|masterUrl|urlDefault|playUrl|photoUrl|srcNoMark|bitrateInfo|stream_url|image_list/i

/** 找一个可用的 Chromium 内核浏览器；找不到返回空串。 */
export function findBrowser(preferred) {
  const wanted = String(preferred || '').trim()
  if (wanted && existsSync(wanted)) return wanted
  const env = process.env.DSH_MEDIA_BROWSER
  if (env && existsSync(env)) return env
  const list = process.platform === 'win32' ? WIN_CANDIDATES : POSIX_CANDIDATES
  for (const candidate of list) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return ''
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** 埋点 / 静态资源域名：它们的 JSON 没有任何媒体信息，不要浪费取 body 的配额。 */
const NOISE_HOST = /(^|\.)(zijieapi\.com|bytednsdoc\.com|douyinstatic\.com|byteimg\.com|snssdk\.com)$/

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.nextId = 0
    this.pending = new Map()
    this.listeners = []
    ws.addEventListener('message', (event) => {
      let msg
      try {
        msg = JSON.parse(event.data)
      } catch {
        return
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message || 'cdp error'))
        else resolve(msg.result)
        return
      }
      if (msg.method) for (const fn of this.listeners) fn(msg)
    })
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = (this.nextId += 1)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error('CDP 超时：' + method))
        }
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  on(fn) {
    this.listeners.push(fn)
  }

  close() {
    try {
      this.ws.close()
    } catch {
      /* 已经关了 */
    }
  }
}

function killTree(child) {
  if (!child || child.killed) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    try {
      child.kill()
    } catch {
      /* 进程已经没了 */
    }
  }
}

/**
 * 打开页面，收集页面自己请求回来的 JSON / HTML、网络资源清单、DOM 里的媒体地址。
 * 返回 { ok, finalUrl, title, json, html, resources, videos, images, error }
 */
export async function capturePage(options = {}) {
  const {
    url,
    browserPath = '',
    timeoutMs = 25000,
    userAgent = '',
    settleMs = 900,
    signal,
  } = options

  const executable = findBrowser(browserPath)
  if (!executable) {
    return { ok: false, error: '本机没有找到 Chrome / Edge，无法用浏览器模式解析' }
  }

  const port = await freePort()
  const profileDir = path.join(os.tmpdir(), `dsh-media-grabber-${process.pid}-${Date.now()}`)
  await fs.mkdir(profileDir, { recursive: true }).catch(() => {})

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--mute-audio',
    '--hide-scrollbars',
    '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--window-size=1280,900',
    userAgent ? `--user-agent=${userAgent}` : '',
    'about:blank',
  ].filter(Boolean)

  // stdio 全部 ignore：既不需要读浏览器日志，也避开管道捕获的限制
  const child = spawn(executable, args, { stdio: 'ignore', windowsHide: true, detached: false })
  const fail = (error) => {
    killTree(child)
    fs.rm(profileDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    return { ok: false, error }
  }
  child.on('error', () => {})

  let target = null
  const deadline = Date.now() + Math.min(timeoutMs, 20000)
  while (Date.now() < deadline) {
    await sleep(250)
    if (signal && signal.aborted) return fail('已取消')
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })).json()
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (target) break
    } catch {
      /* 浏览器还没起好 */
    }
  }
  if (!target) return fail('浏览器没有在预期时间内就绪')

  let ws
  try {
    ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket 连接超时')), 8000)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('WebSocket 连接失败'))
      }, { once: true })
    })
  } catch (err) {
    return fail(err.message)
  }

  const cdp = new Cdp(ws)
  const responses = new Map()
  const queue = []
  const bodies = []
  let picked = 0

  cdp.on((msg) => {
    if (msg.method === 'Network.responseReceived') {
      const p = msg.params
      responses.set(p.requestId, {
        url: p.response.url,
        mime: String(p.response.mimeType || '').toLowerCase(),
        status: p.response.status,
        type: p.type,
        encoded: p.response.encodedDataLength || 0,
      })
      return
    }
    if (msg.method === 'Network.loadingFinished') {
      const meta = responses.get(msg.params.requestId)
      if (!meta) return
      if (meta.url.startsWith('data:')) return
      if (NOISE_HOST.test(hostOf(meta.url))) return
      const isDoc = meta.type === 'Document'
      const isData = /json|html|text\/plain|javascript|xml/.test(meta.mime) || meta.type === 'XHR' || meta.type === 'Fetch'
      if (!isDoc && !isData) return
      if ((msg.params.encodedDataLength || meta.encoded || 0) > 6 * 1024 * 1024) return
      queue.push({ requestId: msg.params.requestId, meta })
    }
  })

  const getBody = async (item) => {
    try {
      const body = await cdp.send('Network.getResponseBody', { requestId: item.requestId }, 8000)
      const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body
      if (!text) return null
      return { url: item.meta.url, mime: item.meta.mime, text: text.length > 800000 ? text.slice(0, 800000) : text }
    } catch {
      return null
    }
  }

  let finalUrl = url
  let title = ''
  try {
    await cdp.send('Page.enable')
    await cdp.send('Network.enable', {
      maxTotalBufferSize: 80 * 1024 * 1024,
      maxResourceBufferSize: 30 * 1024 * 1024,
    })
    if (signal && signal.aborted) return fail('已取消')
    await cdp.send('Page.navigate', { url })
  } catch (err) {
    cdp.close()
    return fail('打开页面失败：' + err.message)
  }

  const startedAt = Date.now()
  const hardDeadline = startedAt + timeoutMs
  let hitAt = 0
  // 详情接口优先：页面会先发一堆推荐/搜索接口，先取“像作品详情”的那几个
  const relevant = (url) =>
    /aweme\/detail|aweme\/v1\/web|statuses\/show|item_detail|\/feed|note_detail|graphql|api\/sns/i.test(url)

  const drain = async () => {
    queue.sort((a, b) => (relevant(b.meta.url) ? 1 : 0) - (relevant(a.meta.url) ? 1 : 0))
    while (queue.length > 0 && picked < 80) {
      const item = queue.shift()
      picked += 1
      const body = await getBody(item)
      if (body) bodies.push(body)
    }
  }

  while (Date.now() < hardDeadline) {
    await sleep(350)
    if (signal && signal.aborted) break
    await drain()
    // 只有“接口 JSON”才算命中：SSR 空壳 HTML 和静态 CDN 上的 .js 都不算
    const isSignalBody = (b) =>
      /json/.test(b.mime) &&
      !/\.js(\?|$)/.test(b.url) &&
      !/douyinstatic|byteimg|zijieapi|bytednsdoc/.test(b.url) &&
      SIGNAL.test(b.text.slice(0, 200000))
    const jsonSignal = bodies.some(isSignalBody)
    if (!hitAt && jsonSignal) hitAt = Date.now()
    const elapsed = Date.now() - startedAt
    // 至少给页面 6.5s 启动时间：签名接口通常要等 JS 起来、首屏渲染完才发
    const minDwell = Math.min(6500, timeoutMs * 0.5)
    if (hitAt && elapsed > minDwell) {
      const idle = Date.now() - hitAt
      if (idle > settleMs && queue.length === 0) break
      if (idle > settleMs + 5000) break
    } else if (elapsed > Math.min(9000, timeoutMs * 0.6) && bodies.some((b) => /html/.test(b.mime))) {
      // 页面压根没有签名接口（例如普通站点），别干等到超时
      break
    }
  }
  const hit = hitAt > 0

  let dom = { href: url, title: '', videos: [], images: [], resources: [] }
  try {
    const evaluated = await cdp.send(
      'Runtime.evaluate',
      {
        returnByValue: true,
        awaitPromise: false,
        expression: `(() => {
          const res = performance.getEntriesByType('resource').map((e) => e.name);
          const vids = [...document.querySelectorAll('video')].map((v) => v.currentSrc || v.src || '');
          const imgs = [...document.querySelectorAll('img')].map((i) => i.currentSrc || i.src || '');
          return JSON.stringify({ href: location.href, title: document.title, res, vids, imgs });
        })()`,
      },
      8000,
    )
    const value = evaluated && evaluated.result && evaluated.result.value
    if (value) {
      const parsed = JSON.parse(value)
      dom = {
        href: parsed.href || url,
        title: parsed.title || '',
        videos: (parsed.vids || []).filter((u) => u && !u.startsWith('blob:') && !u.startsWith('data:')),
        images: (parsed.imgs || []).filter((u) => u && !u.startsWith('data:')),
        resources: parsed.res || [],
      }
    }
  } catch {
    /* DOM 读取失败不影响已收到的 JSON */
  }

  finalUrl = dom.href || url
  title = dom.title || ''

  cdp.close()
  killTree(child)
  await sleep(120)
  await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})

  return {
    ok: true,
    finalUrl,
    title,
    json: bodies.filter((b) => /json/.test(b.mime) || b.text.trim().startsWith('{')),
    html: bodies.filter((b) => /html/.test(b.mime)),
    resources: dom.resources,
    videos: dom.videos,
    images: dom.images,
    hit,
    debug: {
      responses: responses.size,
      finished: picked,
      jsonSeen: [...responses.values()]
        .filter((r) => /json/.test(r.mime) && !/douyinstatic|byteimg/.test(r.url))
        .map((r) => r.url.slice(0, 120))
        .slice(0, 30),
    },
  }
}
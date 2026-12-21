/**
 * 无头浏览器抓取（Chrome DevTools Protocol，零依赖）。
 *
 * 为什么要浏览器：抖音 / 小红书这类站点把播放地址放在带签名参数的接口里，
 * 纯 HTTP 拿到的 HTML 只是个空壳（`_ROUTER_DATA` 里只剩页面参数）。用本机
 * Chrome/Edge 打开真实页面，页面自己会带上合法签名去请求接口，我们只要
 * 在旁边把它们吐出来的 JSON 收下来即可。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { withBrowserPage } from '../browser-session.mjs'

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

/** 埋点 / 静态资源域名：它们的 JSON 没有任何媒体信息，不要浪费取 body 的配额。 */
const NOISE_HOST = /(^|\.)(zijieapi\.com|bytednsdoc\.com|douyinstatic\.com|byteimg\.com|snssdk\.com)$/

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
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

  if (signal?.aborted) return { ok: false, error: '已取消' }
  const executable = findBrowser(browserPath)
  if (!executable) {
    return { ok: false, error: '本机没有找到 Chrome / Edge，无法用浏览器模式解析' }
  }

  try {
    return await withBrowserPage({ executable, userAgent, timeoutMs: Math.min(timeoutMs, 20000), signal },
      (cdp, active) => collectPage(cdp, active, url, timeoutMs, settleMs))
  } catch (err) {
    return { ok: false, error: signal?.aborted ? '已取消' : err.message }
  }
}

async function collectPage(cdp, signal, url, timeoutMs, settleMs) {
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
    const navigation = await cdp.send('Page.navigate', { url })
    if (navigation.errorText) throw new Error('浏览器导航失败')
  } catch (err) {
    throw new Error('打开页面失败：' + err.message)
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
      signal.throwIfAborted()
      const item = queue.shift()
      picked += 1
      const body = await getBody(item)
      if (body) bodies.push(body)
    }
  }

  while (Date.now() < hardDeadline) {
    await sleep(350, null, { signal })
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

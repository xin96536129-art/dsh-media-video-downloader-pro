/** 轻量 HTTP 工具：只依赖 Node 内置 fetch，不引第三方库。 */
import { DEFAULTS } from './config.js'

export class HttpError extends Error {
  constructor(message, info = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = info.status
    this.url = info.url
  }
}

const TRAILING = /[)\]}>"'`.,;:!?，。；：！？、）】」』》…]+$/

/**
 * 从一段分享文本里取出真正的链接。
 * 抖音口令长这样：`7.32 复制打开抖音，看看【作者的作品】标题 https://v.douyin.com/xxxx/ E@u.Ib`，
 * 只有中间那截是 URL，后面的乱码和中文标点都得切掉。
 */
export function extractUrl(text) {
  const input = String(text == null ? '' : text)
  const hit = input.match(/https?:\/\/[^\s<>"'`]+/i)
  if (hit) return hit[0].replace(TRAILING, '')
  // 没有协议头：只在明显是分享域名时才补 https://
  const bare = input.match(/\b((?:[a-z0-9-]+\.)+(?:com|cn|net|tv|co|me|io|app|link|be)\/[^\s<>"'`]*)/i)
  if (bare) return 'https://' + bare[1].replace(TRAILING, '')
  return ''
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

export function originOf(url) {
  try {
    return new URL(url).origin + '/'
  } catch {
    return ''
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 带超时 + 外部取消的 fetch。超时通过 AbortController 实现，避免请求悬挂。 */
export async function request(url, opts = {}) {
  const { method = 'GET', headers = {}, timeoutMs = DEFAULTS.timeoutMs, redirect = 'follow', signal } = opts
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new HttpError('请求超时：' + url)), Math.max(1000, timeoutMs))
  const relay = () => ctrl.abort(new HttpError('已取消'))
  if (signal) {
    if (signal.aborted) ctrl.abort(new HttpError('已取消'))
    else signal.addEventListener('abort', relay, { once: true })
  }
  try {
    return await fetch(url, {
      method,
      redirect,
      signal: ctrl.signal,
      headers: {
        'user-agent': DEFAULTS.userAgent,
        accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...headers,
      },
    })
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', relay)
  }
}

export async function fetchText(url, opts = {}) {
  const res = await request(url, opts)
  const text = await res.text()
  if (!res.ok) {
    throw new HttpError(`HTTP ${res.status}：${url}`, { status: res.status, url: res.url })
  }
  return { url: res.url, status: res.status, text, headers: res.headers }
}

export async function fetchJson(url, opts = {}) {
  const r = await fetchText(url, opts)
  try {
    return { ...r, json: JSON.parse(r.text) }
  } catch {
    throw new HttpError('响应不是 JSON：' + url, { status: r.status, url: r.url })
  }
}

/** 跟随短链拿到落点地址（GET 后立刻丢弃 body，省流量）。 */
export async function follow(url, opts = {}) {
  const res = await request(url, { ...opts, method: 'GET' })
  const finalUrl = res.url || url
  try {
    if (res.body && typeof res.body.cancel === 'function') await res.body.cancel()
  } catch {
    /* 丢掉 body 失败不影响结果 */
  }
  return { finalUrl, status: res.status }
}
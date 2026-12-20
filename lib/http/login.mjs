import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { configuredCookie } from '../engines/acquire.mjs'
import * as bili from '../engines/bili.mjs'
import { parseNetscapeCookies, stripCookiesForDomain } from '../engines/cookies.mjs'
import { COOKIE_FILE } from '../engines/paths.mjs'
import { encodeQrSvg } from '../engines/qr.mjs'
import { badRequest, safeText } from '../protocol.mjs'
import { isBrowserName } from '../settings.mjs'
import { atomicWrite } from '../storage.mjs'

function cookieFile({ text, domain }) {
  const raw = String(text || '').trim()
  if (!raw) throw badRequest('内容为空')
  if (parseNetscapeCookies(raw).length) return raw
  const host = String(domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
  if (!host || /[\t\r\n]/.test(host)) throw badRequest('需要域名（如 youtube.com）')
  const expires = Math.floor(Date.now() / 1000) + 180 * 24 * 3600
  const rows = []
  for (const pair of raw.split(';')) {
    const at = pair.indexOf('=')
    if (at <= 0) continue
    const name = pair.slice(0, at).trim()
    const value = pair.slice(at + 1).trim()
    if (!name || /[\t\r\n]/.test(name + value)) continue
    rows.push(['.' + host, 'TRUE', '/', 'TRUE', expires, name, value].join('\t'))
  }
  if (!rows.length) throw badRequest('没解析出任何 cookie')
  return '# Netscape HTTP Cookie File\n' + rows.join('\n') + '\n'
}

export function createLogin({ loadConfig, readSettings, persistSettings, clearProbes, access }) {
  const { write, revision } = access
  let qr = null

  function invalidate() {
    qr = null
    clearProbes()
    access.invalidate()
  }

  // Serialize only local mutations, never the network check. A stale login must
  // still check the revision *inside* the queue, after any earlier write commits.
  async function save(patch, requireOwner) {
    requireOwner()
    const before = revision()
    const settings = await persistSettings(patch, requireOwner)
    // Logout may already have revoked this login while the write was in progress.
    const superseded = before.aborted
    invalidate()
    return { settings, superseded }
  }

  async function settings({ body, requireOwner }) {
    if (Object.hasOwn(body, 'biliCookie')) throw badRequest('请使用专用登录入口')
    try {
      const { settings } = await write(() => save(body, requireOwner))
      return { ok: true, settings }
    } catch (err) { throw badRequest(err?.message || err) }
  }

  async function status({ requireOwner }) {
    const before = revision()
    const cfg = await write(loadConfig)
    requireOwner()
    before.throwIfAborted()
    const login = await bili.loginStatus(configuredCookie(cfg)).catch(() => ({ login: false }))
    before.throwIfAborted()
    return { ok: true, login }
  }

  const validQr = current => current === qr && current.expires > Date.now()
  async function signIn(cookie, requireOwner, current) {
    const before = revision()
    const login = await bili.loginStatus(cookie).catch(() => ({ login: false }))
    if (!login.login) return null
    return write(async () => {
      if (before.aborted || (current && !validQr(current))) return null
      const { superseded } = await save({ biliCookie: cookie }, () => {
        requireOwner()
        if (before.aborted || (current && !validQr(current))) throw badRequest('登录状态已变更，请重试')
      })
      if (superseded) return null
      requireOwner()
      bili.setCookie(cookie)
      return login
    })
  }

  async function login({ body, requireOwner }) {
    const raw = String(body.cookie || '').trim()
    if (!raw) throw badRequest('请输入 Cookie')
    qr = null // Manual verification supersedes any poll still checking an older QR.
    const cookie = /sessdata=/i.test(raw) ? raw.replace(/^cookie:\s*/i, '') : 'SESSDATA=' + raw
    const account = await signIn(cookie, requireOwner)
    return { ok: Boolean(account), login: account || { login: false } }
  }

  function logout({ requireOwner }) {
    // Revoke pending requests immediately, even while the file cleanup waits.
    invalidate()
    bili.setCookie('')
    return write(async () => {
      requireOwner()
      const cfg = await loadConfig()
      let problem = ''
      // Otherwise the next prepare() silently restores the previous account.
      for (const file of new Set([String(cfg.cookiesFile || ''), COOKIE_FILE])) {
        requireOwner()
        if (!file || !existsSync(file)) continue
        try {
          const raw = await readFile(file, 'utf8')
          const next = stripCookiesForDomain(raw, d => /(^|\.)bilibili\.com$/i.test(d))
          requireOwner()
          if (next !== raw) await atomicWrite(file, next, requireOwner)
        } catch (err) {
          requireOwner()
          problem = String(err?.message || err)
        }
      }
      await save({ biliCookie: '' }, requireOwner)
      bili.setCookie('')
      if (problem) throw new Error(`已退出内存登录，但清理 Cookie 文件失败（可能被占用/只读）：${problem}`)
      return { ok: true }
    })
  }

  async function browser({ body, requireOwner }) {
    const name = String(body.browser || '').trim().toLowerCase()
    if (name && !isBrowserName(name)) throw badRequest('不支持的浏览器')
    await write(() => save({ cookiesFromBrowser: name }, requireOwner))
    return { ok: true }
  }

  function cookies({ body, requireOwner }) {
    const text = cookieFile(body)
    return write(async () => {
      requireOwner()
      const previous = existsSync(COOKIE_FILE) ? await readFile(COOKIE_FILE) : null
      // The current config may already point here. Revoke handles before replacing
      // the file, then roll it back if the second (config) commit cannot happen.
      await atomicWrite(COOKIE_FILE, text, () => { requireOwner(); invalidate() })
      try {
        const { superseded } = await save({ cookiesFile: COOKIE_FILE, biliCookie: '' }, requireOwner)
        if (!superseded) bili.setCookie(configuredCookie({ cookiesFile: COOKIE_FILE }))
      } catch (error) {
        invalidate()
        if (previous === null) await rm(COOKIE_FILE, { force: true })
        else await atomicWrite(COOKIE_FILE, previous)
        throw error
      }
      return { ok: true }
    })
  }

  async function start({ requireOwner }) {
    const pending = {}
    qr = pending
    try {
      const { url, key } = await bili.qrGenerate()
      requireOwner()
      if (pending !== qr) throw new Error('二维码已更新，请重新打开')
      const svg = encodeQrSvg(url, { scale: 4, margin: 4, dark: '#111', light: '#fff' })
      qr = { key, expires: Date.now() + 180000 }
      return { ok: true, key, svg }
    } catch (err) {
      if (pending === qr) qr = null
      return { ok: false, message: safeText(err?.message || err) }
    }
  }

  async function poll({ body, requireOwner }) {
    const key = String(body.key || '')
    if (!key) throw badRequest('缺少 key')
    const current = qr
    if (current?.key !== key || !validQr(current)) return { ok: true, state: 'expired' }
    const result = await bili.qrPoll(key)
    requireOwner()
    if (result.state !== 'ok') {
      if (!validQr(current)) return { ok: true, state: 'expired' }
      if (result.state === 'expired') qr = null
      return { ok: true, state: result.state, message: safeText(result.message) }
    }
    const login = validQr(current) && await signIn(result.cookie || '', requireOwner, current)
    if (!login) return { ok: false, state: 'unknown', message: '登录状态已变化或无效，请重试' }
    return { ok: true, state: 'ok', login }
  }

  return {
    invalidate,
    routes: {
      '/settings': { get: async () => ({ ok: true, settings: await readSettings() }), postJson: settings },
      '/login': { postJson: login },
      '/login/status': { get: status, post: status },
      '/login/browser': { postJson: browser },
      '/login/cookies': { postJson: cookies },
      '/logout': { post: logout },
      '/qr/start': { post: start },
      '/qr/poll': { postJson: poll },
    },
  }
}

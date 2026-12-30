import { clearCredentials, configuredCookie } from '../engines/acquire.mjs'
import * as bili from '../engines/bili.mjs'
import { parseNetscapeCookies, stripCookiesForDomain } from '../engines/cookies.mjs'
import { encodeQrSvg } from '../engines/qr.mjs'
import { badRequest, safeText } from '../protocol.mjs'
import { isBrowserName } from '../settings.mjs'

function cookieFile({ text, domain }) {
  const raw = String(text || '').trim()
  if (!raw) throw badRequest('内容为空')
  const imported = parseNetscapeCookies(raw)
  if (imported.length) {
    // Ignore unrelated comments and malformed lines, never preserve a raw export.
    const lines = imported.filter(c => c.name && c.domain && !/[\x00-\x1f\x7f;]/.test(c.name + c.value + c.path + c.domain))
      .map(c => [(c.httpOnly ? '#HttpOnly_' : '') + (c.includeSubdomains ? '.' : '') + c.domain,
        c.includeSubdomains ? 'TRUE' : 'FALSE', c.path, c.secure ? 'TRUE' : 'FALSE', c.expires, c.name, c.value].join('\t'))
    if (!lines.length) throw badRequest('没有可导入的 Cookie')
    return '# Netscape HTTP Cookie File\n' + lines.join('\n') + '\n'
  }
  const host = String(domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/^\./, '')
  if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i.test(host) || /[\t\r\n]/.test(raw)) throw badRequest('需要有效域名和 Cookie（如 youtube.com）')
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
    clearCredentials()
    clearProbes()
    access.invalidate()
  }

  // Serialize only local mutations, never the network check. A stale login must
  // still check the revision *inside* the queue, after any earlier write commits.
  async function save(patch, requireOwner) {
    requireOwner()
    const before = revision()
    let settings
    try { settings = await persistSettings(patch, requireOwner) } catch (err) {
      if (err.settingsCommitted) invalidate()
      throw err
    }
    // Logout may already have revoked this login while the write was in progress.
    const superseded = before.aborted
    invalidate()
    return { settings, superseded }
  }

  async function settings({ body, requireOwner }) {
    if (Object.hasOwn(body, 'biliCookie') || Object.hasOwn(body, 'cookieText')) throw badRequest('请使用专用登录入口')
    try {
      const { settings } = await write(() => save(body, requireOwner))
      return { ok: true, settings }
    } catch (err) { throw badRequest(err?.message || err) }
  }

  async function status({ requireOwner, signal }) {
    const before = AbortSignal.any([signal, revision()])
    const cfg = await write(loadConfig)
    requireOwner()
    before.throwIfAborted()
    const login = await bili.loginStatus(configuredCookie(cfg), before).catch(() => ({ login: false }))
    before.throwIfAborted()
    return { ok: true, login }
  }

  const validQr = current => current === qr && current.expires > Date.now()
  async function signIn(cookie, requireOwner, signal, current) {
    const before = AbortSignal.any([signal, revision()])
    const login = await bili.loginStatus(cookie, before).catch(() => ({ login: false }))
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

  async function login({ body, requireOwner, signal }) {
    const raw = String(body.cookie || '').trim()
    if (!raw) throw badRequest('请输入 Cookie')
    qr = null // Manual verification supersedes any poll still checking an older QR.
    if (/[\r\n\0]/.test(raw)) throw badRequest('请输入单行的 B 站 Cookie')
    const header = raw.replace(/^cookie:\s*/i, '')
    const cookie = /(?:^|;\s*)sessdata=/i.test(header)
      ? header.split(';').map(v => v.trim()).filter(v => /^(?:SESSDATA|bili_jct|DedeUserID|DedeUserID__ckMd5|sid|buvid3|buvid4)=/i.test(v)).join('; ')
      : 'SESSDATA=' + header.split(';')[0]
    const account = await signIn(cookie, requireOwner, signal)
    return { ok: Boolean(account), login: account || { login: false } }
  }

  function logout({ requireOwner }) {
    // Revoke pending requests immediately, even while the file cleanup waits.
    invalidate()
    return write(async () => {
      requireOwner()
      const cfg = await loadConfig()
      // Only an internal import can survive sign-out. Never read an external
      // jar here, even to preserve non-Bilibili rows.
      const rest = stripCookiesForDomain(cfg.cookieText, d => /(^|\.)bilibili\.com\.?$/i.test(d))
      const cookieText = parseNetscapeCookies(rest).length ? cookieFile({ text: rest }) : ''
      await save({ biliCookie: '', cookiesFile: '', cookiesFromBrowser: '', cookieText }, requireOwner)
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
      invalidate()
      await save({ cookieText: text, cookiesFile: '', cookiesFromBrowser: '', biliCookie: '' }, requireOwner)
      return { ok: true }
    })
  }

  async function start({ requireOwner, signal }) {
    const pending = {}
    qr = pending
    try {
      const { url, key } = await bili.qrGenerate(AbortSignal.any([signal, revision()]))
      requireOwner()
      signal.throwIfAborted()
      if (pending !== qr) throw new Error('二维码已更新，请重新打开')
      const svg = encodeQrSvg(url, { scale: 4, margin: 4, dark: '#111', light: '#fff' })
      qr = { key, expires: Date.now() + 180000 }
      return { ok: true, key, svg }
    } catch (err) {
      if (pending === qr) qr = null
      return { ok: false, message: safeText(err?.message || err) }
    }
  }

  async function poll({ body, requireOwner, signal }) {
    const key = String(body.key || '')
    if (!key) throw badRequest('缺少 key')
    const current = qr
    if (current?.key !== key || !validQr(current)) return { ok: true, state: 'expired' }
    const result = await bili.qrPoll(key, AbortSignal.any([signal, revision()]))
    requireOwner()
    signal.throwIfAborted()
    if (result.state !== 'ok') {
      if (!validQr(current)) return { ok: true, state: 'expired' }
      if (result.state === 'expired') qr = null
      return { ok: true, state: result.state, message: safeText(result.message) }
    }
    const login = validQr(current) && await signIn(result.cookie || '', requireOwner, signal, current)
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

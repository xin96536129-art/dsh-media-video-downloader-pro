/**
 * Netscape cookies.txt 解析工具（B 站/ffmpeg/抖音 jar 共用）。
 * 浏览器导出的 HttpOnly cookie 行以 `#HttpOnly_` 开头，不能当注释跳过。
 */
import { isIP } from 'node:net'

export function parseNetscapeCookies(text) {
  const rows = []
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = raw.trim()
    if (!line) continue
    let httpOnly = false
    if (line.startsWith('#HttpOnly_')) {
      httpOnly = true
      line = line.slice('#HttpOnly_'.length)
    } else if (line.startsWith('#')) {
      continue
    }
    const cols = line.split('\t')
    if (cols.length < 7) continue
    const [domain, includeSubdomains, path, secure, expires, name, ...rest] = cols
    // Empty/zero denotes a session cookie. Never reinterpret malformed expiry as permanent.
    if (!/^\d*$/.test(expires) || !Number.isSafeInteger(Number(expires))) continue
    if (!/^(true|false)$/i.test(includeSubdomains) || !/^(true|false)$/i.test(secure)) continue
    rows.push({
      domain: String(domain || '').replace(/^\./, ''),
      includeSubdomains: /^true$/i.test(includeSubdomains),
      path: path || '/',
      secure: /^true$/i.test(secure),
      expires: Number(expires),
      name: String(name || ''),
      value: rest.join('\t'),
      httpOnly,
    })
  }
  return rows
}

/** host 是否属于 cookie 的 domain（标准后缀匹配，忽略大小写）。 */
export function cookieDomainMatches(host, domain) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '')
  const d = String(domain || '').toLowerCase().replace(/^\./, '')
  if (!h || !d) return false
  return h === d || h.endsWith('.' + d)
}

/** For scoped jars whose consumer still enforces path and Secure per request. */
export function cookieMatchesHost(c, hostname, nowSec = Date.now() / 1000) {
  const host = hostname.toLowerCase()
  const domain = c.domain.toLowerCase()
  if (!domain || domain.startsWith('.') || domain.endsWith('.')) return false
  if (host !== domain && !(c.includeSubdomains && domain.includes('.') && !isIP(host) && host.endsWith('.' + domain))) return false
  if (!c.path.startsWith('/') || /[;\x00-\x1f\x7f]/.test(c.value + c.path)) return false
  if (!/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/.test(c.name)) return false
  return c.expires === 0 || c.expires > nowSec
}

/** Check the actual request, including the path component boundary. */
export function cookieMatchesUrl(c, url, nowSec = Date.now() / 1000) {
  if (url.protocol !== 'https:' && (c.secure || url.protocol !== 'http:')) return false
  if (!cookieMatchesHost(c, url.hostname, nowSec)) return false
  return url.pathname === c.path || url.pathname.startsWith(c.path.endsWith('/') ? c.path : c.path + '/')
}

export function cookieHeader(rows, url, nowSec = Date.now() / 1000) {
  return rows.filter(c => cookieMatchesUrl(c, url, nowSec))
    .sort((a, b) => b.path.length - a.path.length)
    .map(c => `${c.name}=${c.value}`).join('; ')
}

/** Legacy host-only calls refer to the HTTPS root. */
export function cookieHeaderFromJar(text, host, nowSec = Date.now() / 1000) {
  if (!host || /[/?#@\\]/.test(host)) return ''
  let url
  try { url = new URL(`https://${host}/`) } catch { return '' }
  return cookieHeader(parseNetscapeCookies(text), url, nowSec)
}

/** 从 cookies.txt 文本里删掉匹配 domain 的 cookie 行（保留注释与其它站点）。 */
export function stripCookiesForDomain(text, match) {
  return String(text || '').split(/\r?\n/).filter((line) => {
    let probe = line.trim()
    if (!probe) return true
    if (probe.startsWith('#HttpOnly_')) probe = probe.slice('#HttpOnly_'.length)
    else if (probe.startsWith('#')) return true
    const cols = probe.split('\t')
    if (cols.length < 7) return true
    const d = String(cols[0] || '').replace(/^\./, '')
    return !match(d)
  }).join('\n')
}

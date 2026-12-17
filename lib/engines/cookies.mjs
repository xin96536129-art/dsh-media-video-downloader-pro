/**
 * Netscape cookies.txt 解析工具（B 站/ffmpeg/抖音 jar 共用）。
 * 浏览器导出的 HttpOnly cookie 行以 `#HttpOnly_` 开头，不能当注释跳过。
 */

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
    rows.push({
      domain: String(domain || '').replace(/^\./, ''),
      includeSubdomains: /^true$/i.test(includeSubdomains),
      path: path || '/',
      secure: /^true$/i.test(secure),
      expires: Number(expires) || 0,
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

/** 只保留属于 host 且未过期的 cookie，拼成 `a=b; c=d` 请求头。 */
export function cookieHeaderFromJar(text, host, nowSec = Date.now() / 1000) {
  return parseNetscapeCookies(text)
    .filter((c) => c.name && cookieDomainMatches(host, c.domain))
    .filter((c) => !c.expires || c.expires > nowSec)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ')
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

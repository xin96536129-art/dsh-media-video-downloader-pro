import net from 'node:net'
import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { cookieOptions } from './settings.mjs'
import { configuredCookie } from './engines/acquire.mjs'
import * as bili from './engines/bili.mjs'
import { WORK_DIR, loadConfig, resolveProxy, run, resolveYtdlp, ytdlpInvocation, findFfmpeg } from './runtime.mjs'

/** 扫描下载目录：跨会话可见的根源——读磁盘，不读会话状态。 */
export async function listDownloads(limit, root) {
  if (!existsSync(root)) return []
  const exts = ['.mp4', '.mkv', '.webm', '.m4a', '.mp3', '.flv', '.mov', '.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.opus', '.ogg']
  const out = []
  async function walk(dir, depth) {
    if (depth > 2) return
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (!/^\.(?:vlens-yt|bili)-/.test(e.name)) await walk(full, depth + 1)
        continue
      }
      if (!e.isFile()) continue
      const low = e.name.toLowerCase()
      if (!exts.some((x) => low.endsWith(x))) continue
      try {
        const st = await stat(full)
        out.push({ name: e.name, path: full, rel: relative(root, full), size: st.size, mtime: st.mtime.toISOString() })
      } catch { /* 跳过 */ }
    }
  }
  await walk(root, 0)
  out.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)))
  if (typeof limit === 'number' && Number.isFinite(limit)) return out.slice(0, Math.max(0, limit))
  return out
}

// A system proxy can contain credentials that the user never entered in the panel.
// Only the scheme and endpoint belong in the status line, never userinfo or tokens.
function proxyEndpoint(url) {
  if (!url) return ''
  try {
    const { protocol, host } = new URL(url)
    return host && /^(?:https?|socks[45]h?):$/.test(protocol) ? `${protocol}//${host}` : ''
  } catch { return '' }
}

function proxyAlive(url) {
  if (!url) return Promise.resolve(false)
  return new Promise((resolve) => {
    try {
      const u = new URL(url)
      const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
      const sock = net.connect({ host: u.hostname, port })
      let done = false
      const finish = (v) => { if (done) return; done = true; try { sock.destroy() } catch { /* ignore */ } resolve(v) }
      sock.setTimeout(900, () => finish(false))
      sock.once('connect', () => finish(true))
      sock.once('error', () => finish(false))
    } catch { resolve(false) }
  })
}

export async function readState(signal) {
  const cfg = await loadConfig()
  const rs = await resolveYtdlp()
  const ff = await findFfmpeg()
  let version = ''
  if (rs.kind !== 'none') {
    const inv = ytdlpInvocation(rs, ['--version'])
    const r = await run(inv.cmd, inv.args, 20000, inv.env, signal)
    version = (r.stdout || '').trim()
  }
  signal.throwIfAborted()
  const resolved = await resolveProxy(cfg)
  const proxy = { source: resolved.source, url: proxyEndpoint(resolved.url), alive: false }
  if (proxy.url) proxy.alive = await proxyAlive(proxy.url)
  signal.throwIfAborted()
  const account = await bili.loginStatus(configuredCookie(cfg)).catch(() => ({ login: false }))
  signal.throwIfAborted()
  const login = { login: Boolean(account.login), uname: account.uname || '', vip: Boolean(account.vip) }
  return {
    ok: true,
    ytdlp: { ready: rs.kind !== 'none' && Boolean(version), version, kind: rs.kind },
    ffmpeg: { ready: ff !== '', path: ff },
    proxy, login,
    cookies: cookieOptions(cfg).source,
    downloadDir: cfg.downloadDir,
    workDir: WORK_DIR,
  }
}

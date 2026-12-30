import net from 'node:net'
import { readdir, lstat } from 'node:fs/promises'
import { scanIdentity, stamp } from './ledger.mjs'
import { overlapsPrivate } from './observe/paths.mjs'
import { eachFile, isWithin } from './storage.mjs'
import { join, relative } from 'node:path'
import { cookieOptions, proxyEndpoint } from './settings.mjs'
import { configuredCookie } from './engines/acquire.mjs'
import * as bili from './engines/bili.mjs'
import { WORK_DIR, loadConfig, resolveProxy, run, resolveYtdlp, ytdlpInvocation, findFfmpeg } from './runtime.mjs'

/** Only this filesystem scan supplies the identity used for automatic indexing. */
export async function listDownloads(limit, root, { guard, forLedger = false } = {}) {
  const exts = ['.mp4', '.mkv', '.webm', '.m4a', '.mp3', '.flv', '.mov', '.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.opus', '.ogg']
  const out = []
  const incomplete = () => { out.warning = '部分目录或文件无法扫描，请检查权限并刷新后再移走文件' }
  async function walk(dir, depth) {
    if (depth > 2) return
    guard?.()
    if (isWithin(WORK_DIR, dir) || await overlapsPrivate([dir], false, WORK_DIR)) {
      if (!depth) incomplete()
      return
    }
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch (error) {
      if (error.code !== 'ENOENT') incomplete()
      return
    }
    const files = []
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (!/^\.(?:vlens-yt|bili|sheets)-/.test(e.name)) await walk(full, depth + 1)
        continue
      }
      if (!e.isFile()) continue
      const low = e.name.toLowerCase()
      if (low.endsWith('.part.jpg') || !exts.some((x) => low.endsWith(x))) continue
      files.push({ name:e.name, path:full })
    }
    await eachFile(files, async ({ name, path:full }) => {
      guard?.()
      try {
        const st = await lstat(full, { bigint:true })
        if (!st.isFile()) return
        const row = { name, path: full, rel: relative(root, full), size: Number(st.size), mtime: st.mtime.toISOString() }
        // Bind the selection and the visible metadata to the very same stat.
        Object.defineProperty(row, scanIdentity, { value: st.nlink === 1n && st.size > 0n ? stamp(st) : null })
        out.push(row)
      } catch { incomplete() }
    })
  }
  await walk(root, 0)
  // The ledger sorts the merged result. Standalone callers still get newest first.
  if (!forLedger) out.sort((a, b) => b.mtime.localeCompare(a.mtime) || a.path.localeCompare(b.path))
  if (typeof limit === 'number' && Number.isFinite(limit)) return out.slice(0, Math.max(0, limit))
  return out
}

function proxyAlive(url, signal) {
  if (!url || signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    try {
      const u = new URL(url)
      const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
      const sock = net.connect({ host: u.hostname, port, signal })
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
  if (proxy.url) proxy.alive = await proxyAlive(proxy.url, signal)
  signal.throwIfAborted()
  const account = await bili.loginStatus(configuredCookie(cfg), signal).catch(() => ({ login: false }))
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

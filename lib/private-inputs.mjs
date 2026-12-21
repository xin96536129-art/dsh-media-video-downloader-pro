import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { windowsPrivacy } from './windows-privacy.mjs'
import { cookieHeader } from './engines/cookies.mjs'

// For standalone tools which insist on a writable cookie file. Never use the
// downloads folder or the user's source file. mkdtemp creates mode 0700 on Unix.
export async function withPrivateDirectory(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'vlens-private-'))
    .catch(() => { throw new Error('无法创建私有临时目录') })
  try {
    if (process.platform === 'win32') await windowsPrivacy('restrict', Buffer.from(dir))
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      .catch(() => { throw new Error('无法清除临时凭据，请检查系统临时目录') })
  }
}

// FFmpeg does not consistently support reading protocol options from a file.
// Expose only one fixed resource per capability, only for the lifetime of the
// child. Never forward arbitrary headers, caller-supplied destinations or cookies
// across redirects. Seek requests need byte ranges and Content-Range.
async function stream(req, res, entry) {
  const stop = new AbortController()
  res.once('close', () => stop.abort())
  const headers = { 'accept-encoding': 'identity', 'user-agent': entry.ua }
  if (entry.ref) headers.referer = entry.ref
  if (/^bytes=\d+-\d*$/.test(req.headers.range)) headers.range = req.headers.range
  let dst = new URL(entry.url)
  for (let redirects = 0; redirects <= 5; ++redirects) {
    const cookie = cookieHeader(entry.cookies, dst)
    if (!redirects && cookie) headers.cookie = cookie
    else { delete headers.cookie; delete headers.referer }
    const result = await fetch(dst, { method: req.method, headers: { ...headers }, redirect: 'manual', signal: stop.signal })
    const location = result.headers.get('location')
    if ([301, 302, 303, 307, 308].includes(result.status) && location) {
      await result.body?.cancel()
      dst = new URL(location, dst)
      if (dst.protocol !== 'https:' || dst.username || dst.password) break
      continue
    }
    if (![200, 206].includes(result.status)) {
      await result.body?.cancel()
      return res.writeHead(result.status >= 400 ? result.status : 502).end()
    }
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      if (result.headers.has(name)) res.setHeader(name, result.headers.get(name))
    }
    res.writeHead(result.status)
    if (!result.body) return res.end()
    return pipeline(Readable.fromWeb(result.body), res)
  }
  res.writeHead(502).end()
}

export async function withPrivateInputs(args, execute) {
  const entries = new Map(), clean = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '-cookies') { clean.push(args[i]); continue }
    const entry = args[++i]
    const end = args.indexOf(entry?.url, i + 1)
    if (end < 0 || !Array.isArray(entry.cookies) || new URL(entry.url).protocol !== 'https:' ||
        args.slice(i + 1, end).includes('-cookies')) throw new Error('无效的受保护媒体输入')
    clean.push(...args.slice(i + 1, end))
    i = end
    const id = '/' + randomUUID()
    entries.set(id, { ...entry, index: clean.length })
    clean.push('')
  }
  const server = createServer((req, res) => {
    const entry = entries.get(req.url)
    if (!entry || req.headers.origin || req.headers.host !== `127.0.0.1:${server.address()?.port}` ||
        !['GET', 'HEAD'].includes(req.method)) return res.writeHead(404).end()
    res.setHeader('Cache-Control', 'no-store')
    stream(req, res, entry).catch(() => {
      if (res.headersSent) res.destroy()
      else res.writeHead(502).end()
    })
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    for (const [id, entry] of entries) clean[entry.index] = `http://127.0.0.1:${server.address().port}${id}`
    return await execute(clean)
  } finally {
    entries.clear()
    const done = new Promise(resolve => server.close(resolve))
    server.closeAllConnections()
    await done
  }
}

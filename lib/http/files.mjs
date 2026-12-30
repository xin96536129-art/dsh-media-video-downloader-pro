import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, resolve } from 'node:path'
import { fetchRemoteImage } from '../engines/acquire.mjs'
import { pickFolder } from '../folder-picker.mjs'
import { badRequest } from '../protocol.mjs'
import { contained, isWithin } from '../storage.mjs'
import { overlapsPrivate } from '../observe/paths.mjs'
import { RawResponse } from './admission.mjs'

const MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif',
}
const missing = () => new RawResponse(404, 'not found')
function image(body, type, cache = 'no-store') {
  return new RawResponse(200, body, {
    'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': cache,
  })
}

// Only fixed, first-party filenames are resolved relative to the plugin.
const artwork = name => async () => image(await readFile(new URL('../' + name, import.meta.url)),
  'image/webp', 'private, max-age=86400')

export function revealCommand(abs, isDirectory, platform = process.platform) {
  if (platform === 'win32') {
    // Explorer needs one verbatim /select,"path" argument. Reject characters
    // that would break its quoting rather than invoking a shell or escaping twice.
    if (/["\r\n\0]/.test(abs)) throw badRequest('路径包含不支持的字符，无法在资源管理器中定位')
    return { cmd: 'explorer.exe', args: [`/select,"${abs}"`], windowsVerbatimArguments: true }
  }
  return { cmd: platform === 'darwin' ? 'open' : 'xdg-open', args: [isDirectory ? abs : dirname(abs)] }
}

export function fileRoutes({ loadConfig, workDir, photo, revision }) {
  async function preview({ query, signal }) {
    const active = AbortSignal.any([signal, revision()])
    const ref = query.get('url')
    if (ref) {
      const url = photo(ref)
      if (!url) return missing()
      try {
        const img = await fetchRemoteImage(url, active)
        if (active.aborted || photo(ref) !== url) return missing()
        return image(img.body, img.type, 'private, max-age=600')
      } catch { return missing() }
    }
    const abs = resolve(query.get('p') || '')
    const type = MIME[extname(abs).toLowerCase()]
    if (!type || !await contained(workDir, abs) || await overlapsPrivate([abs])) return missing()
    const entry = await stat(abs).catch(() => null)
    if (!entry?.isFile()) return missing()
    return image(await readFile(abs, { signal: active }), type)
  }

  async function open({ body, requireOwner }) {
    if (!body.path || typeof body.path !== 'string') throw badRequest('缺少路径')
    const abs = resolve(body.path)
    const { downloadDir } = await loadConfig()
    requireOwner()
    if (!isWithin(downloadDir, abs) && !isWithin(workDir, abs)) throw badRequest('路径不在允许范围')
    if (!existsSync(abs)) throw badRequest('路径不存在（可能已被移动或删除）')
    if (!await contained(downloadDir, abs) && !await contained(workDir, abs)) throw badRequest('真实路径不在允许范围')
    if (await overlapsPrivate([abs])) throw badRequest('路径不在允许范围')
    const { cmd, args, ...options } = revealCommand(abs, (await stat(abs)).isDirectory())
    requireOwner()
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false, ...options })
        child.once('error', reject)
        child.once('spawn', () => { child.unref(); resolve() })
      })
    } catch { throw new Error('无法启动系统文件管理器') }
    return { ok: true }
  }

  async function folderPicker({ requireOwner }) {
    const { downloadDir } = await loadConfig()
    requireOwner()
    return pickFolder({ current: downloadDir || '' })
  }

  return {
    '/courtyard.webp': { get: artwork('courtyard.webp') },
    '/courtyard-wide.webp': { get: artwork('courtyard-wide.webp') },
    '/image': { get: preview, post: preview },
    '/open': { postJson: open },
    '/folder-picker': { post: folderPicker },
  }
}

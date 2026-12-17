/** 落盘：流式写文件，带体积上限、超时和取消。 */
import { createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { request } from './http.js'

const EXT_BY_TYPE = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'application/vnd.apple.mpegurl': 'm3u8',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
}

const EXT_BY_URL = [
  [/\.mp4(\?|$)/i, 'mp4'],
  [/\.webm(\?|$)/i, 'webm'],
  [/\.mov(\?|$)/i, 'mov'],
  [/\.m3u8(\?|$)/i, 'm3u8'],
  [/\.jpe?g(\?|$)/i, 'jpg'],
  [/\.png(\?|$)/i, 'png'],
  [/\.webp(\?|$)/i, 'webp'],
  [/\.gif(\?|$)/i, 'gif'],
  [/\.avif(\?|$)/i, 'avif'],
  [/\.mp3(\?|$)/i, 'mp3'],
  [/\.m4a(\?|$)/i, 'm4a'],
]

/** 文件名安全的 slug：保留中文，去掉 Windows 非法字符。 */
export function slug(input, fallback = '') {
  const raw = String(input == null ? '' : input)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  return raw.slice(0, 40) || fallback
}

function extFrom(url, contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase()
  if (EXT_BY_TYPE[type]) return EXT_BY_TYPE[type]
  for (const [re, ext] of EXT_BY_URL) if (re.test(url)) return ext
  return 'bin'
}

async function saveOne(url, dir, stem, opts) {
  const { headers = {}, maxBytes, timeoutMs, signal } = opts
  const res = await request(url, { headers, timeoutMs: Math.min(timeoutMs, 120000), signal })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)

  const contentType = res.headers.get('content-type') || ''
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared && declared > maxBytes) {
    throw new Error(`文件 ${(declared / 1048576).toFixed(1)}MB 超过上限 ${(maxBytes / 1048576).toFixed(0)}MB`)
  }

  const ext = extFrom(url, contentType)
  const filePath = path.join(dir, `${stem}.${ext}`)
  let written = 0
  const guard = new Transform({
    transform(chunk, _encoding, callback) {
      written += chunk.length
      if (written > maxBytes) callback(new Error('文件超过体积上限'))
      else callback(null, chunk)
    },
  })

  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(new Error('下载超时')), timeoutMs)
  const relay = () => abort.abort(new Error('已取消'))
  if (signal) {
    if (signal.aborted) abort.abort(new Error('已取消'))
    else signal.addEventListener('abort', relay, { once: true })
  }
  try {
    const body = abort.signal.aborted ? null : Readable.fromWeb(res.body)
    if (!body) throw new Error('已取消')
    await pipeline(body, guard, createWriteStream(filePath), { signal: abort.signal })
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', relay)
  }

  return { path: filePath, bytes: written, url, contentType }
}

async function uniqueFolder(baseDir, name) {
  let candidate = name
  let n = 2
  for (;;) {
    const target = path.join(baseDir, candidate)
    const exists = await fs.access(target).then(() => true).catch(() => false)
    if (!exists) return candidate
    candidate = `${name}-${n}`
    n += 1
  }
}

/**
 * 把解析结果写进磁盘。
 * @returns {Promise<{dir: string, files: Array, failed: Array}>}
 */
export async function saveResolved(resolved, opts = {}) {
  const {
    baseDir,
    maxBytes = 512 * 1024 * 1024,
    maxImages = 30,
    timeoutMs = 300000,
    signal,
  } = opts
  const headers = resolved.headers || {}

  const id = String(resolved.id || '').replace(/[^\w-]/g, '')
  const name = id ? `${resolved.platform}-${id}` : `${resolved.platform}-${slug(resolved.title, 'media')}`
  const folder = await uniqueFolder(baseDir, name)
  const dir = path.join(baseDir, folder)
  await fs.mkdir(dir, { recursive: true })

  const files = []
  const failed = []
  const options = { headers, maxBytes, timeoutMs, signal }

  if (resolved.video) {
    try {
      const saved = await saveOne(resolved.video, dir, 'video', options)
      files.push({ path: saved.path, kind: 'video', bytes: saved.bytes, url: resolved.video })
    } catch (err) {
      failed.push({ url: resolved.video, kind: 'video', error: String(err.message || err) })
    }
  }

  const images = (resolved.images || []).slice(0, Math.max(0, maxImages))
  for (let i = 0; i < images.length; i += 1) {
    const url = images[i]
    const stem = String(i + 1).padStart(2, '0')
    try {
      const saved = await saveOne(url, dir, stem, options)
      files.push({ path: saved.path, kind: 'image', bytes: saved.bytes, url })
    } catch (err) {
      failed.push({ url, kind: 'image', error: String(err.message || err) })
    }
  }

  if (!files.length) {
    const reason = failed.length ? failed.map((f) => `${f.kind}: ${f.error}`).join('；') : '没有可下载的媒体'
    throw new Error('下载失败：' + reason)
  }

  const meta = {
    platform: resolved.platform,
    platformLabel: resolved.platformLabel,
    id: resolved.id || '',
    title: resolved.title || '',
    author: resolved.author || '',
    sourceUrl: resolved.sourceUrl || '',
    finalUrl: resolved.finalUrl || '',
    engine: resolved.engine || '',
    savedAt: new Date().toISOString(),
    files: files.map((f) => ({ path: path.basename(f.path), kind: f.kind, bytes: f.bytes })),
    skipped: (resolved.images || []).length > images.length ? (resolved.images || []).length - images.length : 0,
  }
  await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')

  return { dir, files, failed }
}
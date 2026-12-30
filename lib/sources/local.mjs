/** Only verbatim, user-owned attachments and operator-provisioned, hash-pinned bundles.
 * The tool never accepts filesystem paths, URLs inside a bundle, or raw manifest data. */
import { createHash } from 'node:crypto'
import { open, lstat, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute, join, resolve, extname } from 'node:path'
import { Readable } from 'node:stream'
import { parseCaptions } from '../observe/text.mjs'
import { sourceType } from './manifest.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const digest = data => createHash('sha256').update(data).digest('hex')
const digestPattern = /^[a-f0-9]{64}$/
// The default Node → Web bridge counts chunks, not bytes. Never let a
// blocked disk writer queue tens of thousands of buffers from a large file.
export function response(stream, bytes) {
  const strategy = { highWaterMark: 1024 ** 2, size: chunk => chunk.byteLength }
  return new Response(Readable.toWeb(stream, { strategy }), { headers: { 'content-length': String(bytes) } })
}
const fileName = /^(?![.])(?!con\.|nul\.|aux\.|prn\.|(?:com|lpt)\d\.)[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,144}\.[a-z0-9]{2,5}$/iu
const kinds = {
  video: ['mp4', 'm4v', 'mov', 'mkv', 'webm'], image: ['jpg', 'jpeg', 'png', 'webp'],
  audio: ['flac', 'wav', 'm4a', 'mka', 'mp3'],
}
function kindOf(name) {
  const extension = extname(name).toLowerCase().slice(1)
  return Object.keys(kinds).find(kind => kinds[kind].includes(extension))
}

export { sourceType }

// Search only the visible user-authored file blocks, not tools, replaced history
// or a fork's inherited events. A short digest is accepted only if unambiguous.
export async function attachmentPlan(source, session, attachments, signal) {
  const prefix = source.split(':').at(-1)
  if (!attachments?.readFileStream || !session?.readEvents || !session.surface?.nodes) fail('NOT_FOUND')
  const found = new Map()
  for (const seq of [...session.surface.nodes].slice(-512).reverse()) {
    signal.throwIfAborted()
    if (!session.isOwnSeq(seq)) continue
    const [event] = await session.readEvents(seq, seq + 1)
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user' || event.data.source.principal !== undefined) continue
    for (const block of event.data.content ?? []) {
      if (block?.type !== 'file') continue
      const ref = block.attachment
      if (ref?.attachmentId?.startsWith(`sha256:${prefix}`)) found.set(ref.attachmentId, ref)
    }
  }
  if (found.size !== 1) fail('NOT_FOUND')
  const [ref] = found.values()
  const kind = kindOf(ref.name ?? '')
  if (!kind || !digestPattern.test(ref.attachmentId.slice(7))) fail('UNSUPPORTED_MEDIA')
  // Full and abbreviated lookups of the same upload share a locator. Never
  // group unrelated files under one transport-wide id or a display name.
  return { platform: 'attachment', sourceId: ref.attachmentId, version: ref.attachmentId.slice(7), items: [{ kind,
    quality: '用户提供的完整文件（不代表平台最高档）', object: {
      bytes: ref.bytes, sha256: ref.attachmentId.slice(7),
      open: async signal => response(Readable.from(attachments.readFileStream(ref, signal), { objectMode: false, signal }), ref.bytes),
    } }] }
}

const missingPath = error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code)

async function checkedFile(dir, name) {
  if (typeof name !== 'string' || !fileName.test(name)) fail('INVALID_INPUT')
  const path = join(dir, name)
  let info
  try { info = await lstat(path) } catch (error) { if (missingPath(error)) fail('NOT_FOUND'); throw error }
  if (!info.isFile() || info.nlink !== 1 || await realpath(path) !== path) fail('INVALID_INPUT')
  let handle
  try { handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) }
  catch (error) { if (missingPath(error)) fail('NOT_FOUND'); throw error }
  try {
    const stat = await handle.stat()
    if (info.dev !== stat.dev || info.ino !== stat.ino || !stat.isFile() || stat.nlink !== 1 || await realpath(path) !== path) fail('VERSION_CHANGED')
    return { handle, bytes: stat.size }
  } catch (err) { await handle.close(); throw err }
}

async function smallFile(dir, name, signal) {
  const { handle, bytes } = await checkedFile(dir, name)
  try {
    if (!bytes || bytes > 1024 * 1024) fail('MEDIA_LIMIT')
    signal.throwIfAborted()
    const data = Buffer.alloc(bytes + 1)
    const { bytesRead } = await handle.read(data, 0, bytes + 1, 0)
    if (bytesRead !== bytes) fail('VERSION_CHANGED')
    return data.subarray(0, bytes)
  } finally { await handle.close() }
}

async function resource(dir, descriptor, kind) {
  if (!descriptor || typeof descriptor.file !== 'string' || kindOf(descriptor.file) !== kind || !digestPattern.test(descriptor.sha256)) fail('MISSING_REQUIRED')
  const { handle, bytes } = await checkedFile(dir, descriptor.file)
  await handle.close()
  return { bytes, sha256: descriptor.sha256, async open(signal) {
    signal.throwIfAborted()
    const current = await checkedFile(dir, descriptor.file)
    if (current.bytes !== bytes) { await current.handle.close(); fail('VERSION_CHANGED') }
    const stream = current.handle.createReadStream({ signal, autoClose: true, highWaterMark: 512 * 1024 })
    return response(stream, bytes)
  } }
}

export async function inboxPlan(source, root, signal) {
  if (!root || !isAbsolute(root) || sourceType(source) !== 'inbox') fail('UNSUPPORTED_SOURCE')
  const key = source.slice(6)
  let dir
  try {
    dir = join(await realpath(resolve(root)), key)
    if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) fail('NOT_FOUND')
  } catch (error) {
    if (missingPath(error)) fail('NOT_FOUND')
    throw error
  }
  const raw = await smallFile(dir, 'manifest.json', signal)
  const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  let data
  try { data = JSON.parse(decode(raw)) } catch { fail('INVALID_INPUT') }
  if (!Array.isArray(data?.items) || !data.items.length || data.items.length > 100) fail('MISSING_REQUIRED')
  const plan = { platform: 'inbox', sourceId: key, version: digest(raw), items: [], captions: [], missing: [] }
  if (data.published != null) {
    if (typeof data.published !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(data.published) ||
      !Number.isFinite(Date.parse(data.published))) fail('INVALID_INPUT')
    plan.published = new Date(data.published).toISOString()
  }
  for (const field of ['title', 'author', 'description', 'body']) {
    if (data[field] != null && typeof data[field] !== 'string') fail('INVALID_INPUT')
    if (data[field] != null) plan[field] = data[field]
  }
  if (data.chapters != null) {
    if (!Array.isArray(data.chapters) || data.chapters.length > 2000) fail('INVALID_INPUT')
    plan.chapters = data.chapters.map(({ text, start, end, item = 1 }) => {
      if (!Number.isFinite(start) || start < 0 || (end != null && !(Number.isFinite(end) && end > start)) ||
        !Number.isInteger(item) || !data.items[item - 1] || typeof text !== 'string') fail('INVALID_INPUT')
      return { start, end, text, item }
    })
  }
  for (const [i, part] of data.items.entries()) {
    signal.throwIfAborted()
    if (!part || !Object.hasOwn(kinds, part.kind) || part.slot != null && part.slot !== i + 1) fail('MISSING_REQUIRED')
    const item = { kind: part.kind, object: await resource(dir, part, part.kind), quality: '提供的原文件 · 已固定字节摘要' }
    if (part.audio != null) {
      if (part.kind !== 'video' || part.audioOffset != null && !Number.isFinite(part.audioOffset)) fail('INVALID_INPUT')
      item.audio = await resource(dir, part.audio, 'audio')
      item.audioState = 'separate'
      item.audioOffset = part.audioOffset
    }
    plan.items.push(item)
  }
  if (data.captions != null && (!Array.isArray(data.captions) || data.captions.length > 12)) fail('INVALID_INPUT')
  for (const [i, sub] of (data.captions ?? []).entries()) {
    const item = sub?.item ?? 1
    if (!Number.isInteger(item) || !plan.items[item - 1] || plan.items[item - 1].kind === 'image' ||
      !/^[a-z0-9-]{1,24}$/i.test(sub?.lang ?? 'und') || !/\.(vtt|srt)$/i.test(sub?.file)) fail('INVALID_INPUT')
    const bytes = await smallFile(dir, sub.file, signal)
    if (digest(bytes) !== sub.sha256) fail('VERSION_CHANGED')
    plan.captions.push({ item, id: `S${i + 1}`, lang: sub.lang ?? 'und',
      kind: ['manual', 'auto'].includes(sub.kind) ? sub.kind : 'unknown',
      events: parseCaptions(decode(bytes), extname(sub.file).slice(1).toLowerCase()) })
  }
  return plan
}

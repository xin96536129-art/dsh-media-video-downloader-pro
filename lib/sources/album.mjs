// XHS static albums: validate every original slot before acquiring any image.
import { createHash } from 'node:crypto'
import { checkNativeAccess, restrictedPicture } from '../engines/quality.mjs'
import { listedImages } from './manifest.mjs'
import { mediaResponse, requestDetail, sourceBody, sourceCheck, sourceIssue, sourceRequest } from './request.mjs'

// Public XHS detail pages only. Never use the downloader's filtered list, a
// browser profile, a guessed CDN template or a feed card as the original.
const MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const MAX_PAGE = 4 * 1024 * 1024
const SITE = /^(?:www\.)?xiaohongshu\.com$/
const SHORT = /^(?:www\.)?xhslink\.(?:com|cn)$/
const CDN = /^sns-(?:webpic|img)-[a-z0-9-]+\.xhscdn\.com$/

function reject(code, item) {
  throw Object.assign(new Error('Album source not verified'), { code, ...(item && { item }) })
}
const positive = n => Number.isSafeInteger(n) && n > 0
const decimal = n => /^[1-9]\d*$/.test(n) && positive(Number(n))
const discard = async res => { await res.body?.cancel().catch(() => {}) }

function https(value, item) {
  if (typeof value !== 'string' || value.length > 8192 || !/^https:\/\//.test(value) || /[\x00-\x20\x7f\\#]/.test(value)) reject('SOURCE_MISMATCH', item)
  let url
  try { url = new URL(value) } catch { reject('SOURCE_MISMATCH', item) }
  if (url.port || url.username || url.password) reject('SOURCE_MISMATCH', item)
  return url
}

// Keep cancellation of the original plan effective even when open() receives
// another signal. No ambient credentials or automatic redirect propagation.
async function request(ctx, url, { method = 'GET', headers, item, signal, stage, mobile = true, allowRangeProbe } = {}) {
  const active = AbortSignal.any([ctx.signal, signal, AbortSignal.timeout(item && method === 'GET' ? 90000 : 15000)].filter(Boolean))
  return sourceRequest(stage, url.href, { method, redirect: stage === 'short' ? 'manual' : 'error', credentials: 'omit', signal: active,
    headers: { 'User-Agent': mobile ? MOBILE : DESKTOP, 'Accept-Encoding': 'identity', ...headers } },
    { fetchImpl: ctx.fetchImpl, exact: true, item, allowRangeProbe })
}

async function resolveNote(input, ctx) {
  let url = https(input)
  // Model-visible URLs are bare public links. A short-share token may only
  // originate from the official redirect and go to the selected note page.
  if (input !== url.href || input.includes('?')) reject('SOURCE_MISMATCH')
  const short = SHORT.test(url.hostname)
  if (short) {
    if (!/^\/(?:[ao]\/)?[a-zA-Z0-9_-]{1,128}\/?$/.test(url.pathname)) reject('SOURCE_MISMATCH')
    const res = await request(ctx, url, { stage: 'short' })
    await discard(res)
    if (![301, 302, 303, 307, 308].includes(res.status) || !res.headers.get('location')) throw sourceIssue('short', 'redirect')
    url = https(res.headers.get('location'))
  }
  const match = /^\/(explore|discovery\/item)\/([a-f0-9]{24})\/?$/i.exec(url.pathname)
  if (!SITE.test(url.hostname) || !match) reject('SOURCE_MISMATCH')
  const id = match[2], mobile = short || match[1] === 'discovery/item'
  const page = new URL(`https://www.xiaohongshu.com/${mobile ? 'discovery/item' : 'explore'}/${id}`)
  const tokens = url.searchParams.getAll('xsec_token')
  if (tokens.length > 1) reject('SOURCE_MISMATCH')
  if (short && tokens[0]) {
    page.search = new URLSearchParams({ source: 'webshare', xhsshare: 'pc_web', xsec_token: tokens[0], xsec_source: 'pc_share' })
  }
  return { id, page, mobile }
}

export async function readPage(res, signal, issue) {
  const invalid = field => {
    if (issue) throw issue(field, res.status)
    reject('INTEGRITY_FAILED')
  }
  try {
    const length = res.headers.get('content-length')
    if (res.status !== 200) invalid('status')
    if (!res.body) invalid('body')
    if (res.headers.has('content-range')) invalid('unit')
    if (length !== null && !decimal(length)) invalid('length')
    if (Number(length) > MAX_PAGE) invalid('maximum')
    if (!/^text\/html\b/i.test(res.headers.get('content-type'))) invalid('type')
    const buffer = Buffer.allocUnsafe(MAX_PAGE)
    let bytes = 0
    for await (const chunk of sourceBody(res)) {
      if (signal?.aborted) reject('ABORTED')
      if (bytes + chunk.length > MAX_PAGE) invalid('size')
      buffer.set(chunk, bytes)
      bytes += chunk.length
    }
    const identity = /^identity$/i.test(res.headers.get('content-encoding') ?? 'identity')
    if (signal?.aborted) reject('ABORTED')
    if (length && identity && bytes !== Number(length)) invalid('mismatch')
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes))
  } catch (error) {
    if (signal?.aborted) reject('ABORTED')
    if (requestDetail(error) || ['BUDGET_EXCEEDED', 'INTEGRITY_FAILED'].includes(error?.code)) throw error
    throw sourceIssue('detail', 'invalid')
  } finally { await discard(res) }
}

export function parseXhsDetail(html, id) {
  const marker = /<script\b[^<>]*>\s*window\.__INITIAL_STATE__\s*=\s*/g
  if (!marker.exec(html)) throw sourceIssue('detail', /需手机扫码|请完成验证/.test(html) ? 'restricted' : 'invalid')
  const start = marker.lastIndex, end = html.indexOf('</script>', start)
  if (end < 0 || marker.exec(html)) reject('INTEGRITY_FAILED')
  const raw = html.slice(start, end).trim().replace(/;$/, '')
  let state
  try {
    // Some pages use the JS undefined literal. Never evaluate page code, or
    // rewrite that word inside a quoted paragraph, title or signed URL.
    state = JSON.parse(raw.replace(/"(?:[^"\\]|\\.)*"|\bundefined\b/g, v => v === 'undefined' ? 'null' : v))
  } catch { reject('INTEGRITY_FAILED') }
  const mobile = state?.noteData?.data, desktop = state?.note?.noteDetailMap?.[id]
  if (mobile?.noteData && desktop) reject('SOURCE_MISMATCH')
  const note = mobile?.noteData ?? desktop?.note ?? desktop
  try { checkNativeAccess('xhs', note, state?.noteData, mobile, desktop) }
  catch (error) {
    if (error.code === 'SOURCE_RESTRICTED') throw sourceIssue('detail', 'restricted', { item:error.item })
    throw error
  }
  if (!note) throw sourceIssue('detail', 'invalid')
  if ((note.noteId ?? note.id) !== id || (note.id != null && note.id !== id)) reject('SOURCE_MISMATCH')
  return { note, state }
}

function populated(value) {
  if (value && typeof value === 'object') return Object.keys(value).length > 0
  return Boolean(value)
}

function slots(note) {
  // imageList is the ordered, unpaginated detail field. Comments and related
  // cards have their own paging state and must never extend this list.
  if (note.type !== 'normal' || note.hasVideo || note.hasAudio || [note.video, note.audio, note.music, note.mediaList,
    note.videoList, note.audioList, note.images, note.richText, note.livePhoto].some(populated)) {
    reject('SOURCE_UNSUPPORTED')
  }
  if (typeof note.desc !== 'string' || !note.desc.isWellFormed() || note.descTruncated || note.isDescTruncated || note.isTruncated ||
      note.truncated || note.hasMoreDesc || note.descHasMore || note.isLongText || note.descFolded ||
      (note.descLength != null && note.descLength !== note.desc.length && note.descLength !== [...note.desc].length) ||
      [note.fullText, note.fullDesc, note.longText].some(t => t != null && t !== note.desc)) reject('MISSING_REQUIRED')
  const list = listedImages('xhs', note)
  if (!list.length) reject('MISSING_REQUIRED')
  return list.map((photo, index) => ({ photo, item: index + 1 }))
}

function select({ photo, item }) {
  if ([photo.livePhoto, photo.isLivePhoto, photo.video, photo.videoUrl, photo.audio, photo.stream, photo.isGif, photo.isAnimated].some(populated)) {
    reject('SOURCE_UNSUPPORTED', item)
  }
  const { width, height, fileId, infoList = [] } = photo
  if (!positive(width) || !positive(height) || !Array.isArray(infoList) || infoList.length > 32 || photo.isPreview || photo.isThumbnail ||
      photo.isSuperResolution || (typeof photo.imageScene === 'string' && /PRV|PREVIEW|THUMB/i.test(photo.imageScene))) {
    reject('QUALITY_UNVERIFIED', item)
  }
  const previews = new Set([photo.urlPre]), candidates = new Set(), origins = new Set()
  for (const value of [photo.urlDefault, photo.url]) if (value) candidates.add(value)
  for (const value of [photo.urlOrigin, photo.urlOriginal, photo.originUrl, photo.originalUrl]) if (value) origins.add(value)
  for (const entry of infoList) {
    if (typeof entry?.imageScene !== 'string') reject('QUALITY_UNVERIFIED', item)
    if (/^(WB|H5|ND)_PRV$/.test(entry.imageScene)) { previews.add(entry.url); continue }
    if (!entry.url || (entry.width != null && entry.width !== width) || (entry.height != null && entry.height !== height)) reject('QUALITY_UNVERIFIED', item)
    if (/^(WB|H5|ND)_(DFT|DTL)$/.test(entry.imageScene)) candidates.add(entry.url)
    else if (/^(WB|H5|ND)_ORIGIN$/.test(entry.imageScene)) origins.add(entry.url)
    else reject('QUALITY_UNVERIFIED', item)
  }
  // No ranking by position in infoList, encoded file size, or guessed names.
  // An ambiguous second full rendition makes the whole slot unverifiable.
  const chosen = origins.size ? origins : candidates
  if (chosen.size !== 1) reject('QUALITY_UNVERIFIED', item)
  const [value] = chosen, url = https(value, item)
  if (!CDN.test(url.hostname)) reject('SOURCE_MISMATCH', item)
  const [key, template, ...extra] = url.pathname.split('/').at(-1).split('!')
  const mobile = /^h5_(\d+)(?:jpg|webp)$/.exec(template)
  if (!/^[a-z0-9_-]{16,128}$/i.test(key) || extra.length || previews.has(value) ||
      [...url.searchParams.keys()].some(k => !/^(?:sig|sign|signature|expires?|txsecret|txtime)$/i.test(k)) ||
      (template != null && !(mobile ? Number(mobile[1]) >= width : /^nd_(?:dft|dtl)_[a-z0-9]+_(?:webp|jpg|png)_\d+$/i.test(template)))) {
    reject('QUALITY_UNVERIFIED', item)
  }
  const bound = key === fileId
  if (fileId && !bound) reject('SOURCE_MISMATCH', item)
  if (!template && !bound) reject('QUALITY_UNVERIFIED', item)
  return { item, width, height, url, bound, quality: `XHS 平台交付版 · ${origins.size ? 'origin' : 'detail'} · ${width}×${height}` }
}

const MEDIA_HEADERS = { Referer: 'https://www.xiaohongshu.com/', Accept: 'image/webp,image/jpeg,image/png' }

function properties(res, item, probe = false) {
  const h = res.headers
  const mime = h.get('content-type')?.split(';')[0].trim().toLowerCase()
  const length = h.get('content-length'), range = h.get('content-range')
  const bytes = probe ? Number(/^bytes 0-0\/(\d+)$/.exec(range)?.[1]) : Number(length)
  if (res.status !== (probe ? 206 : 200) || !decimal(length) || !positive(bytes) || (probe ? length !== '1' : range !== null) ||
      !['image/jpeg', 'image/png', 'image/webp'].includes(mime) || !/^identity$/i.test(h.get('content-encoding') ?? 'identity')) {
    reject('INTEGRITY_FAILED', item)
  }
  const etag = h.get('etag'), md5 = probe ? null : h.get('content-md5')
  if (md5 !== null && !/^[a-zA-Z0-9+/]{22}==$/.test(md5)) reject('INTEGRITY_FAILED', item)
  return { bytes, mime, md5, etag, strong: /^"[\x21\x23-\x7e]{1,256}"$/.test(etag) }
}

async function pin(ctx, { url, item, bound }) {
  let res = await request(ctx, url, { stage: 'pin', method: 'HEAD', headers: MEDIA_HEADERS, item, allowRangeProbe: bound })
  const probe = [405, 501].includes(res.status) && bound
  if (probe) {
    await discard(res)
    res = await request(ctx, url, { stage: 'pin', headers: { ...MEDIA_HEADERS, Range: 'bytes=0-0' }, item })
  }
  try {
    const meta = properties(res, item, probe)
    return meta
  } finally { await discard(res) }
}

function resource(ctx, { url, item }, meta) {
  return { bytes: meta.bytes, async open(signal) {
    const headers = meta.strong ? { ...MEDIA_HEADERS, 'If-Match': meta.etag } : MEDIA_HEADERS
    const res = await request(ctx, url, { stage: 'image', headers, item, signal })
    try {
      const current = properties(res, item)
      if (!res.body || current.bytes !== meta.bytes || current.mime !== meta.mime || (meta.etag && current.etag !== meta.etag) ||
          (meta.md5 && current.md5 && meta.md5 !== current.md5)) {
        reject('INTEGRITY_FAILED', item)
      }
      // One response, no continuation or alternate URL. Ingest counts the
      // streamed bytes and verifies full static decode and exact dimensions.
      const checksum = meta.md5 || current.md5
      if (!checksum) return res
      const hash = createHash('md5')
      const stream = res.body.pipeThrough(new TransformStream({
        transform(chunk, controller) { hash.update(chunk); controller.enqueue(chunk) },
        flush() { if (hash.digest('base64') !== checksum) sourceCheck('INTEGRITY_FAILED', item) },
      }))
      return mediaResponse(res, stream, { 'content-length': String(meta.bytes), 'content-type': meta.mime })
    } catch (err) { await discard(res); throw err }
  } }
}

export async function xhsDetail(input, ctx) {
  const { id, page, mobile } = await resolveNote(input, ctx)
  const res = await request(ctx, page, { stage: 'detail', mobile, headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' } })
  const { note } = parseXhsDetail(await readPage(res, ctx.signal), id)
  return { id, note }
}

export async function planAlbum(input, { signal, fetchImpl = globalThis.fetch } = {}, detailRecord) {
  const ctx = { signal, fetchImpl }
  const { id, note } = detailRecord ?? await xhsDetail(input, ctx)
  const denied = checkNativeAccess('xhs', note)
  // Validate *every* slot first. Repeated URLs share a pin but remain separate
  // requestable items with their own 1-based error positions.
  const selected = slots(note).map(select)
  const items = [], missing = [], pins = new Map(), identity = []
  for (const entry of selected) {
    const { url, width, height, quality } = entry
    if (!pins.has(url.href)) pins.set(url.href, await pin(ctx, entry))
    const meta = pins.get(url.href)
    items.push({ kind: 'image', width, height, quality, object: resource(ctx, entry, meta) })
    identity.push([url.hostname, url.pathname.split('/').at(-1), width, height, meta])
  }
  const title = typeof note.title === 'string' ? note.title : undefined
  const name = note.user?.nickname ?? note.user?.nickName
  const author = typeof name === 'string' ? name : undefined
  const published = (typeof note.time === 'string' || typeof note.time === 'number') && /^\d{13}$/.test(note.time)
    ? new Date(Number(note.time)).toISOString() : undefined
  if (!title) missing.push('title:unknown')
  if (!author) missing.push('author:unknown')
  if (!published) missing.push('published:unknown')
  let cover
  if (note.cover) {
    try {
      if (restrictedPicture(note.cover)) reject('SOURCE_RESTRICTED')
      const entry = select({ photo: note.cover })
      if (denied(entry.url.href)) reject('SOURCE_RESTRICTED')
      cover = resource(ctx, entry, await pin(ctx, entry))
    } catch (err) { missing.push(err.code === 'SOURCE_RESTRICTED' ? 'cover:restricted' : 'cover:failed') }
  } else missing.push('cover:unknown')
  if (signal?.aborted) reject('ABORTED')
  const updated = typeof note.lastUpdateTime === 'string' || positive(note.lastUpdateTime) ? note.lastUpdateTime : null
  const version = createHash('sha256').update(JSON.stringify([id, updated, title, author, published, note.desc, identity])).digest('hex')
  return { platform: 'xhs', sourceId: id, version, title, author, body: note.desc, published, items, cover, missing }
}

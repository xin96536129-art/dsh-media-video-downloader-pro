/** A candidate is not a receipt. Only private transports retain URLs and
 * credentials. Both consumers bind their selection to the same catalog. */
import { createHash } from 'node:crypto'
import { checkNativeAccess, highestVariant } from '../engines/quality.mjs'

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function reject(code, item) {
  throw Object.assign(new Error('Source unavailable'), { code, ...(item && { item }) })
}

// An exact byte count constrains every label for that file in this catalog.
// Connect only identical, full URLs and explicitly interchangeable transports
// on a single row. Never collapse by path, rendition name or unsigned URL.
export function bindLengths(rows, field = 'size') {
  const links = new Map(), sizes = new Map()
  const urls = row => [row.url, ...(row.backups ?? [])]
  for (const row of rows) {
    for (const url of urls(row)) {
      if (typeof url !== 'string' || !url) continue
      if (!links.has(url)) links.set(url, [])
      links.get(url).push(row)
    }
  }
  const seen = new Set()
  for (const root of rows) {
    if (seen.has(root)) continue
    let bytes
    const group = new Set([root]), addresses = new Set()
    for (const row of group) {
      seen.add(row)
      const n = row[field]
      if (Number.isSafeInteger(n) && n > 0) {
        if (bytes && bytes !== n) throw Object.assign(new Error('作品清单：同址文件字节数不一致，请重新解析。'), { code:'SOURCE_MISMATCH' })
        bytes = n
      }
      for (const url of urls(row)) {
        if (addresses.has(url) || !links.has(url)) continue
        addresses.add(url)
        for (const alias of links.get(url)) group.add(alias)
      }
    }
    if (!bytes) continue
    for (const row of group) row[field] = bytes
    for (const url of addresses) sizes.set(url, bytes)
  }
  return sizes
}

// Validate the declared order before projecting the album or accepting a
// user's subset. A complete subset of an incomplete list is not a receipt.
export function listedImages(source, work) {
  const dy = source === 'douyin'
  const rows = (dy ? work.images : work.imageList) ?? []
  const counts = dy ? [work.image_count] : [work.imageCount, work.imagesCount, work.imageNum]
  const more = dy ? work.has_more : work.hasMore || work.hasMoreImages || work.imageHasMore ||
    work.imageListHasMore || work.hasNextPage || work.nextCursor
  function incomplete(item) {
    throw Object.assign(new Error('作品详情：图集清单不完整或顺序不一致，请重新解析。'),
      { code:dy && item ? 'QUALITY_UNVERIFIED' : 'MISSING_REQUIRED', ...(item && { item }) })
  }
  if (!Array.isArray(rows) || rows.length > 100 || counts.some(n => n != null && n !== rows.length) ||
      more && (rows.length || !dy || work.images != null)) incomplete()
  const base = rows[0]?.index
  for (const [i, row] of rows.entries()) {
    if (!row || (base != null || row.index != null) && (![0,1].includes(base) || row.index !== base + i)) incomplete(i + 1)
  }
  return rows
}

// Keep extractor-only facts separate from the serializable panel/tool model.
const facts = new WeakMap()
export function bindDetails(info, detail) { facts.set(info, detail); return info }
export function details(info) { return facts.get(info) }

const ticket = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}'
// Admission, disclosure and staging policy are one table. A download engine
// is not permission to send a page, a generic stream URL or credentials to it.
export const routes = Object.freeze({
  bilibili: { remote: true, label: 'B 站公开 UGC 视频（多 P 指定 ?p=）',
    match: /^https:\/\/(?:(?:www\.)?bilibili\.com\/video\/(?:BV[a-zA-Z0-9]{10}|av\d+)\/?(?:\?p=\d+)?|b23\.tv\/[\w-]+\/?)$/ },
  douyin: { remote: true, label: '抖音视频或图集（含短链）',
    match: /^https:\/\/(?:v\.douyin\.com\/[\w-]{1,128}|(?:(?:www|m)\.)?(?:ies)?douyin\.com\/(?:share\/)?(?:video|note|slides)\/\d{15,25})\/?$/ },
  xhs: { remote: true, label: '小红书视频或普通图文',
    match: /^https:\/\/(?:www\.)?(?:xiaohongshu\.com\/(?:explore|discovery\/item)\/[a-fA-F0-9]{24}|xhslink\.(?:com|cn)\/(?:[ao]\/)?[a-zA-Z0-9_-]+)\/?$/ },
  probe: { remote: true, label: 'probe:本会话短期候选（含可核验的 yt-dlp、浏览器来源）', match: new RegExp(`^probe:${ticket}$`) },
  download: { remote: false, label: 'download:本会话已保存任务 ID', match: new RegExp(`^download:${ticket}$`) },
  attachment: { remote: false, label: 'attachment:当前上传文件摘要', match: /^attachment:(?:sha256:)?[a-f0-9]{8,64}$/ },
  inbox: { remote: false, label: 'inbox:预置素材名', match: /^inbox:[a-z0-9][a-z0-9_-]{0,63}$/ },
})
export const sourceHelp = 'open：' + Object.values(routes).map(r => r.label).join('、') + '。仅纯 HTTPS 作品链接或指定句柄，不传路径、签名、直链或凭据。'
export function sourceType(source) {
  if (typeof source !== 'string' || !source.length || source.length > 190 || /[\s\0\\#@]/.test(source)) reject('UNSUPPORTED_SOURCE')
  for (const [type, rule] of Object.entries(routes)) if (rule.match.test(source)) return type
  reject('UNSUPPORTED_SOURCE')
}

export function candidates(info, input) {
  const a = info.assets ?? info, platform = info.source
  if (platform === 'douyin' || platform === 'xhs') checkNativeAccess(platform, details(info))
  const sourceId = ({ bilibili: info.bvid, douyin: info.awemeId, xhs: info.noteId })[platform] || info.id
  // Extractor ids can be empty or reused on unrelated sites. Bind a generic
  // work to its page on both paths, without exposing the page in a receipt.
  const page = ['browser', 'ytdlp'].includes(platform) && (info.webpage || input)
  const workId = page ? digest([platform, page, sourceId]) : sourceId
  const videos = a.videos ?? info.qualities ?? [], audios = a.audios ?? [], images = a.images ?? [], covers = a.covers ?? []
  const highest = highestVariant(videos, platform)
  return { platform, sourceId, workId, videos, audios, images, covers, highest, author: a.author ?? info.up?.name ?? info.uploader,
    title: info.title, body: info.desc, description: info.description, published: info.published,
    chapters: info.chapters, captions: info.captions, part: platform === 'bilibili' ? info.page : undefined }
}

const sidecars = ['title', 'author', 'published', 'description', 'body', 'captions', 'chapters', 'cover']
// The stamp can travel to a download job or a read catalog. It contains no
// extractor values, file names, raw identifiers, signed URLs or credentials.
export function edition(plan, purpose) {
  const missing = [...(plan.missing ?? [])]
  for (const key of sidecars) {
    if (!(key === 'cover' ? plan.cover : plan[key]?.length) && !missing.some(s => s.startsWith(key + ':'))) missing.push(`${key}:not-provided`)
  }
  const parts = plan.items.map((p, index) => Object.freeze({ position: index + 1, kind: p.kind,
    audio: p.audioState ?? (p.kind === 'image' ? 'absent' : 'inspect'), bytes: p.object?.bytes, audioBytes: p.audio?.bytes,
    selection: digest([p.id, p.quality, p.audioId, p.object?.version, p.object?.sha256, p.audio?.version, p.audio?.sha256]) }))
  const locator = digest([plan.platform, plan.workId ?? plan.sourceId, plan.part])
  const selection = purpose === 'save' ? 'user-selection' : plan.platform === 'download' ? 'saved-selection' :
    ['inbox', 'attachment'].includes(plan.platform) ? 'supplied' : plan.platform === 'browser' ? 'page-only' : 'authorized-catalog'
  const cover = plan.cover && [plan.cover.version, plan.cover.sha256, plan.cover.bytes, plan.cover.id]
  const version = digest([locator, plan.version, parts, sidecars.map(k => k === 'cover' ? cover : plan[k]), [...new Set(missing)].sort()])
  return Object.freeze({ platform: plan.platform, purpose, selection, locator, version,
    parts: Object.freeze(parts), missing: Object.freeze(missing) })
}

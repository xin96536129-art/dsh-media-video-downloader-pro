import { UA_MOBILE, registerVisitor, parseDouyinShare, douyinCandidates } from '../engines/douyin.mjs'
import { douyinFloor, dyMedia, isDouyinPlay, pinDouyinVideo } from './douyin-pin.mjs'
import { normalize as xhsCandidates, pictureUrl } from '../engines/xhs.mjs'
import { checkNativeAccess, restrictedPicture, restrictedRow } from '../engines/quality.mjs'
import { xhsDetail, planAlbum, readPage } from './album.mjs'
import { parseCaptions } from '../observe/text.mjs'
import { candidates, digest, listedImages, reject } from './manifest.mjs'
import { address, discard, exchange, pin } from './transport.mjs'
import { pageIssue, sourceBody, sourceIssue } from './request.mjs'

const dyPage = name => /^(?:(?:www|v|m)\.)?(?:ies)?douyin\.com$/.test(name)
const xhsMedia = name => /^(?:[a-z0-9-]+\.)+xhscdn\.com$/.test(name)
const positive = n => Number.isSafeInteger(n) && n > 0
const string = v => typeof v === 'string' && v.length ? v : undefined
const published = n => positive(n) && n < 8640000000000000 ? new Date(n).toISOString() : undefined
const headers = { 'User-Agent': UA_MOBILE, 'Accept-Language': 'zh-CN,zh;q=0.9' }

async function douyinDetail(source, ctx) {
  let url = address(source, dyPage), id, kind
  for (let n = 0; n < 4; ++n) {
    const part = /^\/(?:share\/)?(video|note|slides)\/(\d{15,25})\/?$/.exec(url.pathname)
    if (part) { [, kind, id] = part; break }
    if (url.hostname !== 'v.douyin.com') reject('SOURCE_MISMATCH')
    const res = await exchange(ctx, url, { stage: 'short', headers })
    await discard(res)
    const target = res.headers.get('location')
    if (![301,302,303,307,308].includes(res.status) || !target) throw sourceIssue('short', 'redirect')
    let next
    try { next = new URL(target, url) } catch { throw sourceIssue('short', 'redirect') }
    url = address(next.href, dyPage)
  }
  if (!id) reject('SOURCE_MISMATCH')
  ctx.onWork?.(id)
  // One ephemeral visitor, no imported jar and no forwarded short-link data.
  const visitor = await registerVisitor(ctx.signal, ctx.fetchImpl)
  const page = new URL(`https://www.iesdouyin.com/share/${kind === 'slides' ? 'slides' : 'video'}/${id}/`)
  const res = await exchange(ctx, page, { stage: 'detail', headers: visitor ? { ...headers, Cookie: `ttwid=${visitor.value}` } : headers })
  const item = parseDouyinShare(await readPage(res, ctx.signal, pageIssue), id, true, res.status)
  return { id, item }
}

export async function optionalCover(ctx, plan, value, restricted = false) {
  if (restricted || ctx.denied?.(value)) { plan.missing.push('cover:restricted'); return }
  if (!value) return
  try { plan.cover = await pin(ctx, value, 'image') }
  catch (e) {
    ctx.signal.throwIfAborted()
    if (e.code === 'BUDGET_EXCEEDED') throw e
    plan.missing.push(e.code === 'SOURCE_RESTRICTED' ? 'cover:restricted' : 'cover:failed')
  }
}

// Keep exact timed text only for recognized, bounded sources. Do not infer
// there is no speech or onscreen text from an empty subtitle list.
export async function captions(ctx, plan, list) {
  if (!Array.isArray(list) || !list.length) return
  plan.captions = []
  if (list.length > 128) reject('TEXT_LIMIT')
  for (const [index, row] of list.entries()) {
    const id = 'S' + (index + 1)
    let res
    try {
      if (restrictedRow(row) || ctx.denied?.(row?.url)) reject('SOURCE_RESTRICTED')
      const format = String(row?.format ?? '').toLowerCase()
      if (!['vtt','srt','webvtt','json'].includes(format)) reject('UNSUPPORTED_CAPTIONS')
      res = await exchange(ctx, address(row.url, ctx.allowed), { stage: 'captions', headers: ctx.headers })
      if (res.status !== 200 || !res.body || res.headers.has('content-range')) reject('INVALID_CAPTIONS')
      const chunks = []; let bytes = 0
      for await (const chunk of sourceBody(res)) {
        bytes += chunk.length
        if (bytes > 4 * 1024 ** 2) reject('TEXT_LIMIT')
        chunks.push(chunk)
      }
      if (res.headers.has('content-length') && Number(res.headers.get('content-length')) !== bytes) reject('INVALID_CAPTIONS')
      const events = parseCaptions(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)), format)
      plan.captions.push({ id, item: 1, kind: row.kind ?? 'unknown', lang: typeof row.lang === 'string' && /^[a-z0-9_-]{1,40}$/i.test(row.lang) ? row.lang : 'und', events })
    } catch (e) {
      ctx.signal.throwIfAborted()
      if (e.code === 'BUDGET_EXCEEDED') throw e
      plan.missing.push(`${id}:${e.code === 'SOURCE_RESTRICTED' ? 'restricted' : 'failed'}`)
    } finally { await discard(res) }
  }
}

export async function planDouyin(input, options, detail) {
  const ctx = { ...options, allowed: dyMedia, redirect: true, headers: { ...headers, Referer: 'https://www.douyin.com/' } }
  const { id, item } = detail ?? await douyinDetail(input, ctx)
  if (!/^\d{15,25}$/.test(id) || item?.aweme_id !== id) reject('SOURCE_MISMATCH')
  ctx.denied = checkNativeAccess('douyin', item)
  if (item.has_more || item.desc_truncated) reject('MISSING_REQUIRED')
  const video = item.video, list = listedImages('douyin', item), primary = video?.play_addr?.url_list?.[0]
  const plan = { platform: 'douyin', sourceId: id, version: digest([id, item.create_time, item.update_time, video?.vid]),
    title: string(item.item_title) ?? string(item.desc), body: string(item.desc), author: string(item.author?.nickname),
    published: published(Number(item.create_time) * 1000), items: [], missing: [] }
  if (list.length) {
    if (primary && !/\.mp3(?:[?&#]|$)|music-east|music-west|ies-music/i.test(primary)) reject('SOURCE_UNSUPPORTED')
    // Validate all slots before requesting any. Never filter/reindex a missing
    // image. A soundtrack is not a timed slideshow or an extra video frame.
    const slots = list.map((p, i) => {
      if (!positive(p.width) || !positive(p.height) || p.is_preview || p.is_live_photo || p.video || p.live_photo || p.is_animated) reject('QUALITY_UNVERIFIED', i + 1)
      const url = p.origin_url_list?.[0] ?? p.url_list?.[0] ?? p.download_url_list?.[0]
      if (!url || /~(?:tplv-[^/]*-resize|resize|thumb)|[?&](?:resize|thumbnail)=/i.test(url)) reject('QUALITY_UNVERIFIED', i + 1)
      address(url, dyMedia)
      return { width: p.width, height: p.height, url }
    })
    for (const [i, slot] of slots.entries()) {
      const { width, height, url } = slot
      plan.items.push({ kind: 'image', id: `img${i + 1}`, width, height, quality: `抖音交付图 ${width}×${height}`,
        object: await pin({ ...ctx, item: i + 1 }, url, 'image') })
    }
    if (primary) {
      if (slots.length === 100) reject('SOURCE_LIMIT')
      plan.items.push({ kind: 'audio', quality: '作品配套音轨（未提供逐图同步）', object: await pin(ctx, primary, 'audio') })
      plan.missing.push('album:sync-unverified')
    } else if (item.music) plan.missing.push('album:audio-unverified')
    return plan
  }
  if (!primary) reject('QUALITY_UNVERIFIED')
  const entry = address(primary, dyMedia), play = isDouyinPlay(entry)
  let object
  const info = await douyinCandidates(item, id, { signal: ctx.signal,
    pinOriginal: async (value, spec) => {
      object = await pinDouyinVideo(ctx, value, spec)
      return object.bytes
    } })
  const { highest } = candidates(info)
  if (!highest || !object || highest.size !== object.bytes) reject('QUALITY_UNVERIFIED')
  plan.items.push({ kind: 'video', id: highest.id, object, ...douyinFloor(video),
    ...(!play && positive(highest.width) && positive(highest.pixelHeight) && { width: highest.width, height: highest.pixelHeight }),
    duration: positive(video.duration) ? video.duration / 1000 : undefined,
    audioState: audioDeclaration(video.has_audio, plan), quality: play ? '抖音平台原档请求（实测见目录）' : '抖音清单唯一完整文件' })
  const subs = video.video_subtitle_list ?? item.video_subtitle_list
  if (Array.isArray(subs)) await captions(ctx, plan, subs.map(s => ({ url: s?.url ?? s?.url_list?.[0],
    lang: s?.language_code, format: s?.format, isRestricted:restrictedRow(s) })))
  if (Array.isArray(item.chapter_list)) {
    if (item.chapter_list.some(restrictedRow)) plan.missing.push('chapters:restricted')
    else if (item.chapter_list.every(p => Number.isSafeInteger(p?.timestamp) && p.timestamp >= 0 && string(p.desc))) {
      plan.chapters = item.chapter_list.map(p => ({ start: p.timestamp / 1000, text: p.desc, item: 1 }))
    } else plan.missing.push('chapters:unverified')
  }
  const artwork = video.origin_cover?.url_list?.[0] ? video.origin_cover : video.cover
  await optionalCover(ctx, plan, artwork?.url_list?.[0], restrictedRow(artwork))
  return plan
}

// A matching short edge alone cannot rule out a lower-resolution crop. Allow
// portrait/landscape rotation but check both axes of the decoded original.
function resolutionFloor(rows) {
  return { minEdge: Math.max(...rows.map(r => Math.min(+r.width, +r.height))),
    minLongEdge: Math.max(...rows.map(r => Math.max(+r.width, +r.height))) }
}

// Inspect all delivered tracks. Missing declarations are not proof of either
// an original soundtrack or silence; an explicit contradiction still fails.
function audioDeclaration(value, plan) {
  if (value === true) return 'embedded'
  if (value === false) return 'absent'
  plan.missing.push('audio:declaration-unverified')
  return 'inspect'
}

export async function planXhs(input, options, cached) {
  const ctx = { ...options, allowed: xhsMedia, headers: { ...headers, Referer: 'https://www.xiaohongshu.com/' } }
  const record = cached ?? await xhsDetail(input, ctx)
  const { id, note } = record
  if (!/^[a-f0-9]{24}$/i.test(id) || (note.noteId ?? note.id) !== id || note.id && note.id !== id) reject('SOURCE_MISMATCH')
  ctx.denied = checkNativeAccess('xhs', note)
  if (note.type !== 'video') return planAlbum(input, options, record)
  if (!note.video?.media?.stream || note.livePhoto || note.videoList?.length || note.hasMore || note.hasMoreDesc || note.descTruncated ||
      note.isDescTruncated || note.isTruncated || note.descFolded || note.truncated || note.video.isPreview) reject('MISSING_REQUIRED')
  const groups = Object.entries(note.video.media.stream)
  if (groups.some(([key, list]) => !Array.isArray(list) || list.length > 128 || list.length && !['h264','h265','h266','av1'].includes(key))) reject('QUALITY_UNVERIFIED')
  const rows = groups.flatMap(([, list]) => list)
  if (!rows.length || rows.some(s => !s?.masterUrl || s.isPreview || s.isDrm || !positive(+s.width) || !positive(+s.height))) reject('QUALITY_UNVERIFIED')
  const info = xhsCandidates(note, id), { videos, highest } = candidates(info)
  const original = highest?.id === 'xhs:origin'
  if (!highest || !original && videos.length !== rows.length) reject('QUALITY_UNVERIFIED')
  const object = await pin(ctx, highest.url, 'video', highest.size)
  const secs = Number(note.video.capa?.duration) || Number(highest.durationMs || rows[0].duration) / 1000
  const plan = { platform: 'xhs', sourceId: id, version: digest([id, note.lastUpdateTime, highest.id, object.version]),
    title: string(note.title), body: string(note.desc), author: string(info.up.name), published: published(+note.time), missing: [],
    items: [{ id: highest.id, kind: 'video', object, ...resolutionFloor(rows), duration: secs > 0 ? secs : undefined,
      ...(original ? {} : { width: highest.width, height: highest.pixelHeight,
        codec: { h264: 'h264', h265: 'hevc', av1: 'av1', h266: 'vvc' }[highest.codecId],
        ...(highest.fps > 0 && { expected: { fps: highest.fps } }) }),
       quality: original ? '小红书平台原档（实测见目录）' : `小红书清单 ${highest.height}P · ${highest.codec}${highest.fps ? ` · 标称 ${highest.fps}fps` : ''}` }] }
  plan.items[0].audioState = audioDeclaration(note.hasAudio, plan)
  const art = note.cover ?? note.imageList?.[0]
  const value = pictureUrl(art,ctx.denied)
  if (art && !value && !restrictedPicture(art) && !ctx.denied(art.urlDefault ?? art.url)) plan.missing.push('cover:unverified')
  else await optionalCover(ctx, plan, value, !!art && !value)
  return plan
}

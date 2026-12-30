import { isDeepStrictEqual } from 'node:util'
import { createDownloadPlan } from './download-plan.mjs'
import { selectionKey } from './engines/quality.mjs'
import { candidates, details, digest } from './sources/manifest.mjs'

// Only reconstruct public work pages. Never persist a redirect, a URL received
// from an extractor, an access token, or even a platform's opaque track IDs.
function page(platform, key) {
  if (typeof key !== 'string' || key.length > 80) return ''
  if (platform === 'douyin' && /^[1-9]\d{14,24}$/.test(key)) return `https://www.douyin.com/video/${key}`
  if (platform === 'xhs' && /^[a-f0-9]{24}$/i.test(key)) return `https://www.xiaohongshu.com/explore/${key}`
  if (platform === 'ytdlp' && /^[\w-]{11}$/.test(key)) return `https://www.youtube.com/watch?v=${key}`
  if (platform === 'bilibili') {
    const m = /^(BV[a-zA-Z0-9]{10}):([1-9]\d{0,5}):([1-9]\d{0,15})$/.exec(key)
    if (m && Number.isSafeInteger(+m[3])) return `https://www.bilibili.com/video/${m[1]}?p=${m[2]}`
  }
  return ''
}

function youtube(input, id) {
  const u = new URL(input)
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
  if (u.hostname === 'youtu.be') return u.pathname === `/${id}`
  if (!/^(?:(?:www|m|music)\.)?youtube\.com$/.test(u.hostname)) return false
  return u.pathname === '/watch' ? u.searchParams.getAll('v').length === 1 && u.searchParams.get('v') === id
    : ['/shorts/', '/embed/', '/live/'].some(prefix => u.pathname === prefix + id)
}

function identity(info, input) {
  const platform = info.source
  const raw = details(info)
  let key
  if (platform === 'bilibili') {
    if (!Number.isSafeInteger(info.page) || !Number.isSafeInteger(info.cid)) return null
    key = `${info.bvid}:${info.page}:${info.cid}`
  } else if (platform === 'douyin') {
    key = info.awemeId
    if (raw?.aweme_id != null && raw.aweme_id !== key) return null
  } else if (platform === 'xhs') {
    key = info.noteId
    if (raw?.noteId != null && raw.noteId !== key) return null
  } else if (platform === 'ytdlp') {
    key = info.id
    if (raw?.extractor_key !== 'Youtube' || raw.id !== key || raw.is_live || raw.is_upcoming ||
        !youtube(info.webpage, key) || !youtube(input, key)) return null
  }
  const url = page(platform, key)
  return url ? { url, platform, key } : null
}

const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const shape = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  fields.every(k => Object.hasOwn(value, k)) && Object.keys(value).length === fields.length

export function validOrigin(origin) {
  if (!shape(origin, ['url','platform','key','spec'])) return false
  const { url, platform, key, spec } = origin
  if (!url || url !== page(platform, key) || !shape(spec, ['kind','format','video','audio','stamp'])) return false
  const { kind, format, video, audio, stamp } = spec
  if (!hash(stamp)) return false
  const sound = platform === 'bilibili' || platform === 'ytdlp'
  if (kind === 'video') return format === '' && hash(video) && (audio === '' || sound && hash(audio))
  return kind === 'audio' && sound && video === '' && hash(audio) &&
    (format === 'mp3' || platform === 'bilibili' && format === 'm4a')
}

function unique(rows, token) {
  const matches = rows.filter(row => row.id != null && row.id !== '' && digest(String(row.id)) === token)
  if (matches.length !== 1) throw new Error('原档位缺失或不唯一，请重新解析并选择')
  return matches[0]
}

// Preserve exact rendition facts (including fields omitted from the panel),
// not array position, UI labels, estimated yt-dlp sizes or signed transports.
function facts(info, catalog, field, token) {
  if (!token) return null
  const row = unique(catalog[field], token)
  const raw = info[field] ? unique(info[field], token) : row
  const project = r => [r.qn, r.width, r.pixelHeight, r.height, r.fps, r.exactRate, r.codec,
    r.codecProfile, r.bandwidth, r.hdr, r.depth, r.ext, r.silent, r.kbps, r.language, r.role,
    r.sampling, r.channels, info.source === 'ytdlp' ? null : r.size]
  return [project(row), project(raw)]
}

export function makeOrigin({ url, info, plan, item } = {}) {
  try {
    const { kind } = item
    if (!['video','audio'].includes(kind) || plan.source !== info.source) return null
    const work = identity(info, url)
    if (!work) return null
    const catalog = candidates(info)
    if (plan.id !== catalog.sourceId || plan.page !== info.page) return null
    const v = kind === 'video' ? plan.video : null
    if (kind === 'video' && (!v || v.synthetic || plan.split)) return null
    const format = v ? '' : plan.split ? 'm4a' : plan.audioFormat
    const video = v ? digest(String(v.id)) : ''
    const yt = info.source === 'ytdlp'
    const selected = v || plan.soundTrack
    const evidence = selected?.[selectionKey]
    const aid = yt ? (v ? v.audioId : selected?.id) : plan.audio?.id
    if (yt && (!evidence?.listed || selected.work !== work.key || (!v || v.merge) && !aid)) return null
    const audio = aid == null ? '' : digest(String(aid))
    const raw = details(info)
    const stamp = digest([work.platform, work.key, kind, format, video, audio, info.duration, info.version,
      raw?.video?.vid, raw?.video?.consumer?.originVideoKey?.split(/[?#]/)[0],
      facts(info, catalog, 'videos', video), !yt && facts(info, catalog, 'audios', audio),
      v?.merge, v?.embedded, evidence?.work, evidence?.tracks, evidence?.inherited])
    const origin = { ...work, spec: { kind, format, video, audio, stamp } }
    return validOrigin(origin) ? origin : null
  } catch { return null }
}

export function replayArgs(origin, info) {
  if (!validOrigin(origin)) throw new Error('来源记录无效，请手动确认原链接')
  let work
  try { work = identity(info, origin.url) } catch { /* malformed probe */ }
  if (!work || work.platform !== origin.platform || work.key !== origin.key) {
    throw new Error('重新解析的作品、分 P 或来源不符，已停止下载')
  }
  const { kind, format, video, audio } = origin.spec
  const catalog = candidates(info)
  const pick = {}
  if (video) pick.videoId = unique(catalog.videos, video).id
  if (audio && info.source === 'bilibili') pick.audioId = unique(catalog.audios, audio).id
  if (kind === 'audio') pick[format === 'mp3' ? 'audioMp3' : 'audio'] = true
  const args = { pick }
  const plan = createDownloadPlan(info, args)
  if (!isDeepStrictEqual(origin, makeOrigin({ url: origin.url, info, plan, item: { kind } }))) {
    throw new Error('原画质、音轨或作品版本已变化，请重新解析并选择')
  }
  return args
}

// Hints only: filenames are not proof of identity, edition or quality.
export function legacyUrl(text) {
  if (typeof text !== 'string' || text.length > 4096) return ''
  const name = text.trim().split(/[\\/]/).pop()
  const tokens = [...name.matchAll(/\[([^\[\]]+)\]|【([^【】]+)】/g)].map(m => m[1] || m[2])
  const bracketed = tokens.length > 0
  if (!bracketed) tokens.push(name.replace(/\.(mp4|mkv|webm|m4a|mp3|mov|flv|opus|ogg|jpg|jpeg|png|webp|avif|gif)$/i, ''))
  const urls = new Set()
  for (const token of tokens) {
    const m = /^(BV[0-9a-zA-Z]{10}|av[1-9]\d{0,14})(?:_P([1-9]\d{0,5}))?$/.exec(token)
    if (m) urls.add(`https://www.bilibili.com/video/${m[1]}${m[2] ? '?p=' + m[2] : ''}`)
    else if (/^[1-9]\d{18}$/.test(token)) urls.add(page('douyin', token))
    else if (/^[a-f0-9]{24}$/i.test(token)) urls.add(page('xhs', token))
    // yt-dlp writes [id]; don't turn an arbitrary 11-letter title into a URL.
    else if (bracketed && /^[\w-]{11}$/.test(token) && /[A-Za-z]/.test(token) && /[0-9_-]/.test(token)) urls.add(page('ytdlp', token))
  }
  return urls.size === 1 ? [...urls][0] : ''
}

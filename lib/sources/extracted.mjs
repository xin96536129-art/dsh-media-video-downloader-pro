/** Narrow the extractor's candidate list *before* issuing a capability.
 * Never replay an extractor, downloader command, browser or headers on open.
 * No guessing a companion track, decoding manifests, or taking a fallback
 * when the highest declared rendition cannot be examined. */
import { candidates, digest, details, reject } from './manifest.mjs'
import { address, pin, publicHost } from './transport.mjs'
import { captions, optionalCover } from './native.mjs'
import { codecRank, extractedSidecars, rankRenditions, restrictedRow, soundtrack, validFormatId, verifyEmbedded, verifyHighest, verifyTrack } from '../engines/quality.mjs'

const positive = n => Number.isSafeInteger(n) && n > 0
const pageOnly = name => publicHost(name) && !/(^|\.)(?:bilibili\.com|b23\.tv|(?:ies)?douyin\.com|xiaohongshu\.com|xhslink\.(?:com|cn))$/.test(name)
// Selection precedes admission: dropping restricted rows during ranking could
// silently issue a capability for a different video or voice. An approved
// save is not authority to use a non-public row for temporary observation.
function publicRow(row) {
  if (!row || row.availability && row.availability !== 'public') reject('SOURCE_RESTRICTED')
  verifyTrack(row)
}
function urlFor(row) {
  publicRow(row)
  if (row.fragments || row.manifest_url || row.is_from_start ||
      row.protocol && row.protocol !== 'https' || /preview|storyboard|trailer/i.test(row.format_note ?? '')) reject('SOURCE_UNSUPPORTED')
  return address(row.url, publicHost).href
}
function videoFields(v) {
  const width = Number(v.width), height = Number(v.height)
  if (!positive(width) || !positive(height)) reject('QUALITY_UNVERIFIED')
  return { width, height }
}

// Preserve measurable declarations in the private plan, never stream URLs
// or free-form extractor notes in the public catalog. An extractor's codec
// label can be a family name, RFC 6381 identifier or simply unknown.
function representation(v, a) {
  const number = n => Number.isFinite(+n) && +n > 0 ? +n : undefined
  const codec = ['h264', 'hevc', 'vp9', 'av1'][codecRank(v.vcodec)] ??
    (/^(?:mpeg4|vp8|mpeg2video|theora|prores|ffv1)$/i.test(v.vcodec) ? String(v.vcodec).toLowerCase() : undefined)
  const range = v.dynamic_range
  const hdr = /^(?:HDR|HLG|DV|DOLBY VISION)/i.test(range) ? true : /^SDR$/i.test(range) ? false : undefined
  const audio = a && { rate: number(a.asr), channels: number(a.audio_channels),
    codec: /^(?:aac|mp4a\.40)(?:\.|$)/i.test(a.acodec) ? 'aac' :
      /^(?:flac|alac|opus|mp3|ac3|eac3|vorbis|pcm_[su]\d+(?:le|be))$/i.test(a.acodec) ? String(a.acodec).toLowerCase() : undefined }
  return { codec, depth: number(v.bit_depth), hdr, fps: number(v.fps), audio }
}

function selectTracks(a, raw) {
  if (!raw?.id || String(raw.id) !== String(a.sourceId) || raw.is_live || ['is_live','is_upcoming','post_live'].includes(raw.live_status) ||
      raw.entries || raw._type && raw._type !== 'video') reject('SOURCE_RESTRICTED')
  const list = raw.formats?.length ? raw.formats : [raw]
  if (!Array.isArray(list) || list.length > 1024) reject('SOURCE_LIMIT')
  const video = rankRenditions(list), v = video[0]
  if (!v || !validFormatId(v.format_id) || v.format_id !== a.highest?.id ||
      list.filter(row => row?.format_id === v.format_id).length !== 1) reject('QUALITY_UNVERIFIED')
  for (const row of video) videoFields(row)
  const dim = videoFields(v)
  verifyHighest(v, list)
  if (!v.acodec) reject('QUALITY_UNVERIFIED')
  let sound
  if (v.acodec === 'none') {
    sound = soundtrack(list)
    if (sound && sound.vcodec !== 'none') reject('QUALITY_UNVERIFIED')
    if (!sound && video.some(t => t.acodec !== 'none')) reject('MISSING_REQUIRED')
  } else verifyEmbedded(v, list)
  const audioState = sound ? 'separate' : v.acodec === 'none' ? 'absent' : 'embedded'
  return { ...dim, id: a.highest.id, audioState, expected: representation(v, sound ?? (v.acodec !== 'none' ? v : undefined)),
    url: urlFor(v), bytes: v.filesize,
    ...(sound && { audio: urlFor(sound), soundBytes: sound.filesize, audioId: sound.format_id }) }
}

export function extraction(info, input) {
  const raw = details(info), a = candidates(info, input)
  publicRow(raw)
  const page = address(info.webpage || input, pageOnly)
  const requested = address(input, pageOnly)
  if (page.hostname !== requested.hostname) reject('SOURCE_MISMATCH')
  if ([page, requested].some(u => /\.(?:mp4|mov|webm|flv|m4[vap]|mp[23]|mkv|ts|aac|wav|flac)\/?$/i.test(u.pathname) ||
      [...u.searchParams.keys()].some(key => /^(?:auth|api[_-]?key|credential|cookie|token|sig|signature|access[_-]?token|x-amz-.+)$/i.test(key)))) reject('SOURCE_UNSUPPORTED')
  const track = info.source === 'browser' && raw?.singleVideo && a.videos.length === 1
    ? { id: 'single', url: urlFor(a.highest), audioState: 'inspect' }
    : info.source === 'ytdlp' ? selectTracks(a, raw) : reject('SOURCE_UNSUPPORTED')
  if ([page.href, requested.href].includes(track.url)) reject('SOURCE_UNSUPPORTED')
  const subs = [], missing = [], denied = extractedSidecars(raw)
  if (denied(track.url) || denied(track.audio)) reject('SOURCE_RESTRICTED')
  for (const [kind, byLanguage] of [['manual', raw.subtitles], ['auto', raw.automatic_captions]]) {
    for (const [lang, rows] of Object.entries(byLanguage ?? {})) {
      const row = Array.isArray(rows) && rows.find(r => ['srt','vtt','webvtt'].includes(r?.ext))
      if (!row || subs.length >= 32) { if (!missing.includes('captions:partial')) missing.push('captions:partial'); continue }
      if (denied(row.url)) { missing.push('captions:unavailable'); continue }
      try { subs.push({ lang, kind, format: row.ext, url: urlFor(row) }) } catch { missing.push('captions:unavailable'); break }
    }
  }
  if (Array.isArray(raw.chapters) && raw.chapters.some(restrictedRow)) missing.push('chapters:restricted')
  const chapters = raw.chapters?.length <= 2000 && Array.isArray(raw.chapters) && raw.chapters.every(c => !restrictedRow(c) &&
    typeof c?.title === 'string' && c.title && Number.isFinite(c.start_time) && c.start_time >= 0 &&
    (c.end_time == null || c.end_time > c.start_time)) ? raw.chapters.map(c => ({ text: c.title, start: c.start_time, end: c.end_time, item: 1 })) : []
  const hosts = [...new Set([page.hostname, ...[track.url, track.audio, ...subs.map(s => s.url)].filter(Boolean).map(url => new URL(url).hostname)])]
  if (hosts.length > 8 || hosts.join(',').length > 512) reject('SOURCE_LIMIT')
  // A thumbnail cannot add a host to the scope offered for approval.
  let cover
  const thumbnail = raw.thumbnail || info.cover
  if (denied(thumbnail)) missing.push('cover:restricted')
  else if (thumbnail) {
    try { cover = address(thumbnail, host => hosts.includes(host) && publicHost(host)).href }
    catch { missing.push('cover:restricted') }
  }
  const sourceId = a.workId, version = digest([sourceId, track, subs])
  return { hosts, track, subs, cover, plan: { platform: info.source, sourceId, version, title: info.title, author: a.author,
    description: typeof raw.description === 'string' ? raw.description : undefined, chapters, missing,
    ...(positive(raw.timestamp) && raw.timestamp < 8640000000000 && { published: new Date(raw.timestamp * 1000).toISOString() }) },
    duration: info.duration > 0 ? info.duration : undefined }
}

export async function planExtraction(proof, options) {
  const { hosts, track, subs, plan, duration } = proof
  const ctx = { ...options, allowed: name => hosts.includes(name) && publicHost(name), headers: { 'User-Agent': 'Mozilla/5.0' } }
  const { width, height, id, audioId, audioState } = track
  const object = await pin(ctx, track.url, 'video', track.bytes)
  const audio = track.audio && await pin(ctx, track.audio, 'audio', track.soundBytes)
  const quality = plan.platform === 'browser' ? '页面声明的唯一媒体（不代表站点全库最高）' : '解析清单选档（声明与实测分列）'
  const { expected } = track
  const result = { ...plan, missing: [...plan.missing], items: [{ kind: 'video', id, audioId, width, height, duration,
    audioState, object, audio, expected, quality: expected?.fps ? `${quality} · 标称 ${expected.fps}fps` : quality }] }
  if (expected) {
    if (!expected.codec) result.missing.push('video:codec-declaration-unverified')
    if (!expected.fps) result.missing.push('video:fps-not-declared')
    if (expected.audio && !expected.audio.codec) result.missing.push('audio:codec-declaration-unverified')
  }
  if (audio) result.missing.push('audio:offset-unverified')
  if (plan.platform === 'browser') result.missing.push('quality:page-scope')
  await captions(ctx, result, subs)
  await optionalCover(ctx, result, proof.cover)
  return result
}

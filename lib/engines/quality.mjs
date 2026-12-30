import { sourceIssue } from '../sources/request.mjs'

/**
 * 画质候选的共享纯函数（无网络、无状态，便于单测）。
 *
 * 统一模型：每个候选流是一个 video variant：
 *   id       —— 唯一流 ID（下载时 pick.videoId 用它精确定位）
 *   qn       —— 档位/分辨率 ID（兼容旧 pick.videoQn；同组共享）
 *   group    —— 面板主画质卡的分组键（同组共享）
 *   groupLabel —— 主卡标题（分辨率优先，如 1080P 高清 / 1080P 原画 · 156.2 MB）
 *   fps / codec / height / bandwidth / size / vip / merge / ext
 */

export function codecRank(vcodec) {
  const c = String(vcodec ?? '')
  if (/^(?:avc|h\.?264)/i.test(c)) return 0
  if (/^(?:hev1|hvc1|hevc|h\.?265|dvh1|dvhe)/i.test(c)) return 1
  if (/^vp0?9/i.test(c)) return 2
  if (/^av0?1/i.test(c)) return 3
  return 4
}

const CODEC_NAMES = ['H.264', 'H.265', 'VP9', 'AV1', '其他']

export function codecName(vcodec) {
  return CODEC_NAMES[codecRank(vcodec)] || '其他'
}

export function sizeOf(f) {
  return Number(f?.filesize) || Number(f?.filesize_approx) || 0
}

export function heightLabel(height) {
  const h = Number(height) || 0
  if (h >= 4320) return '8K'
  if (h >= 2880) return '5K'
  if (h >= 2160) return '4K'
  if (h >= 1440) return '2K'
  if (h >= 1080) return '1080P'
  if (h >= 720) return '720P'
  return h ? `${h}P` : '视频'
}

const hasAudio = f => Boolean(f?.acodec && f.acodec !== 'none')
const hasVideo = f => Boolean(f?.vcodec && f.vcodec !== 'none')
const separateAudio = f => hasAudio(f) && !hasVideo(f)
const number = n => Number.isFinite(+n) && +n > 0 ? +n : 0
const area = f => (number(f.width) || number(f.height)) * number(f.height)
const hdr = f => +/^(?:HDR|HLG|DV|DOLBY VISION)/i.test(f.dynamic_range)
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const byId = (a, b) => compare(String(a.format_id), String(b.format_id))
const compareCodec = (x, y) => codecRank(x) - codecRank(y) ||
  (codecRank(x) === 4 ? compare(x, y) : 0)
export const validFormatId = id => typeof id === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,199}$/.test(id)

// Rank the complete candidate set BEFORE presentation compaction. Neither the
// presence of an audio-only row nor the ordering supplied by an extractor is
// evidence that a progressive video has lower quality. Compare rates only
// inside a codec, and don't compare aggregate A/V sizes to video-only sizes.
export function rankRenditions(formats) {
  const separate = formats.some(separateAudio)
  const sound = f => +(hasAudio(f) || separate)
  const role = f => !hasAudio(f) ? 0 : ({ original:2, main:1, other:0 })[trackRole(f)]
  return formats.filter(hasVideo).sort((a,b) => sound(b) - sound(a) || area(b) - area(a) ||
    number(b.fps) - number(a.fps) || hdr(b) - hdr(a) || number(b.bit_depth) - number(a.bit_depth) ||
    compareCodec(a.vcodec, b.vcodec) || number(b.vbr) - number(a.vbr) ||
    +hasAudio(a) - +hasAudio(b) || role(b) - role(a) || sizeOf(b) - sizeOf(a) || byId(a,b))
}

function trackRole(f) {
  const note = `${f.format_note ?? ''} ${f.audio_role ?? ''} ${f.role ?? ''}`
  if (/\b(?:dub(?:bed)?|commentary|descriptive|audio description|not original|non[- ]original)\b|译配|配音|解说/i.test(note) ||
      f.is_original === false || f.is_dubbed || f.audio_description) return 'other'
  if (f.is_original === true || /\boriginal\b|原声|原音/i.test(note)) return 'original'
  return 'main'
}

function program(rows) {
  const original = rows.filter(f => trackRole(f) === 'original')
  const pool = original.length ? original : rows.filter(f => trackRole(f) === 'main')
  if (!pool.length || new Set(pool.map(f => String(f.language ?? '').toLowerCase())).size !== 1) {
    throw Object.assign(new Error('无法确认原声音轨，请重新解析'), { code: 'AMBIGUOUS_ITEM' })
  }
  return pool
}

export function verifyTrack(row) {
  if (row.has_drm || row.is_drm || row.is_preview || row.is_restricted || row.is_unavailable ||
      /\b(?:preview|storyboard|trailer)\b/i.test(row.format_note ?? '')) {
    throw Object.assign(new Error('流受限或仅供预览，请重新解析'), { code: 'SOURCE_RESTRICTED' })
  }
}

// Native state must be checked before stripping fields or doing media I/O.
// Only inspect work / rendition / image records for this work; never recurse
// into recommendations, creator profiles or unrelated works on the page.
const protectedFlags = ['isPreview','is_preview','isDrm','is_drm','hasDrm','has_drm','isDRM','hasDRM','isTrial','is_trial',
  'isEncrypted','is_encrypted','isRestricted','is_restricted','isUnavailable','is_unavailable','drm_tech_type']
const privateFlags = ['isPrivate','is_private','isDeleted','is_delete','is_deleted','isLocked','is_locked','is_lock','is_prohibited',
  'isPaid','is_paid','needPay','need_pay','needLogin','need_login']
const capabilities = ['canView','canRead','allow_share']
export const nativeAccessFields = Object.freeze([...protectedFlags,...privateFlags,...capabilities])
const asserted = x => x != null && ![false,0,'','0','false'].includes(x)
export const protectedRow = row => protectedFlags.some(k=>asserted(row?.[k]))
export const restrictedRow = row => !!row && (protectedRow(row) || privateFlags.some(k=>asserted(row[k])) ||
  capabilities.some(k=>[false,0,'0','false'].includes(row[k])))

// Denials belong to the request target, not just the spelling or position of
// the first candidate. Index all siblings before projecting any of them. Keep
// the query (it can select the actual rendition), never send this index out.
const list = value => Array.isArray(value) ? value : []
const imageFields = ['url','urlDefault','urlOrigin','urlOriginal','originUrl','originalUrl']
function target(value) {
  if (typeof value !== 'string' || !value) return
  try {
    const url = new URL(value.startsWith('//') ? 'https:' + value : value)
    if (url.protocol === 'http:') url.protocol = 'https:' // legacy artwork/subtitle upgrade
    url.hash = ''
    return url.href
  } catch { return value }
}
export function deniedTargets(rows, denied = restrictedRow) {
  const urls = new Set()
  for (const row of rows) if (row && denied(row)) {
    for (const key of [...imageFields,'subtitle_url','urlPre']) if (row[key]) urls.add(target(row[key]))
    for (const key of ['url_list','origin_url_list','download_url_list']) for (const url of list(row[key])) urls.add(target(url))
  }
  urls.delete(undefined)
  return url => urls.size > 0 && urls.has(target(url))
}

export function extractedSidecars(work) {
  const rows = [...list(work?.thumbnails)]
  for (const tracks of [work?.subtitles,work?.automatic_captions]) {
    for (const group of Object.values(tracks ?? {})) for (const row of list(group)) rows.push(row)
  }
  return deniedTargets(rows, row => restrictedRow(row) || row.availability && row.availability !== 'public' ||
    /\b(?:preview|storyboard|trailer)\b/i.test(row.format_note ?? ''))
}

const previewScene = row => /^(?:WB|H5|ND)_PRV$/.test(row?.imageScene)
export function restrictedPicture(photo) {
  return restrictedRow(photo) || list(photo?.infoList).some(row => !previewScene(row) && restrictedRow(row))
}
export function requireResource(denied, value) {
  if (denied(value)) block()
}
function block(item) {
  throw Object.assign(new Error('作品或所列素材访问受限、受保护或仅供预览'), {code:'SOURCE_RESTRICTED', ...(item && {item})})
}
// An error wrapper invalidates even a seemingly usable payload. Only explicit
// refusal codes establish an access denial. Never search the work's free text.
export const xhsDenials = Object.freeze(['denied', 'forbidden', 'access_denied', 'unauthorized', '401', '403'])
export function checkNativeAccess(source, work, ...wrappers) {
  if (!['douyin','xhs'].includes(source)) return
  function check(row) { if (restrictedRow(row)) block() }
  for (const w of wrappers) check(w)
  check(work)
  if (source === 'xhs') {
    let failed = false
    for (const row of [...wrappers, work]) {
      if (!row?.error) continue
      const error = row.error, code = error.code ?? error
      if (restrictedRow(error) || (['string','number'].includes(typeof code) && xhsDenials.includes(String(code).toLowerCase()))) block()
      failed = true
    }
    if (failed) throw sourceIssue('detail', 'reported')
  }
  if (!work) return
  const v = work.video
  check(work.status);check(v);check(v?.consumer);check(v?.media);check(v?.media?.stream);check(v?.play_addr)
  const pictures = list(work.imageList), images = list(work.images)
  const sides = [v?.origin_cover,v?.cover,v?.dynamic_cover,work.author?.avatar_thumb,
    ...list(v?.video_subtitle_list), ...list(work.video_subtitle_list)]
  for (const p of [...pictures,work.cover]) {
    const blocked = restrictedPicture(p)
    if (blocked) sides.push({...p,isRestricted:true})
    for (const row of list(p?.infoList)) sides.push(blocked ? {url:row?.url,isRestricted:true} : row)
  }
  const denied = deniedTargets(sides)
  for (const [i,p] of pictures.entries()) {
    if (restrictedRow(p)) block(i+1)
    if (work.type === 'video') continue // optional artwork, checked separately
    if (restrictedPicture(p) || imageFields.some(k=>denied(p?.[k])) ||
        list(p?.infoList).some(row=>!previewScene(row) && denied(row?.url))) block(i+1)
  }
  for (const [i,p] of images.entries()) {
    if (restrictedRow(p) || [p?.origin_url_list,p?.url_list,p?.download_url_list].some(a=>denied(a?.[0]))) block(i+1)
  }
  if (images.length && v?.play_addr?.url_list?.length) { check(work.music);check(work.music?.play_url) }
  for (const u of list(v?.play_addr?.url_list)) requireResource(denied,u)
  for (const group of [v?.bit_rate,...Object.values(v?.media?.stream ?? {})]) {
    for (const row of list(group)) {
      check(row);check(row?.play_addr);requireResource(denied,row?.masterUrl)
      for (const u of list(row?.backupUrls)) requireResource(denied,u)
    }
  }
  return denied
}

export function verifyEmbedded(row, formats) {
  if (hasAudio(row) && !program(formats.filter(f => hasVideo(f) && hasAudio(f))).includes(row)) {
    throw Object.assign(new Error('当前画质没有可核验的主音轨，请明确选择'), { code: 'AMBIGUOUS_ITEM' })
  }
}

// A smaller progressive format is useful as an explicit choice. It is not
// evidence that a larger rendition missing its audio is unavailable.
export function verifyHighest(row, formats) {
  if (formats.some(f => hasVideo(f) && area(f) > area(row))) {
    throw Object.assign(new Error('更大画幅的音轨或标识不完整，请明确选择画质'), { code: 'MISSING_REQUIRED' })
  }
}

// The return value is a private extractor row, never a client-supplied ID.
// An audio-only export can use embedded audio when there is no separate track.
export function soundtrack(formats, audioOnly = false) {
  const rows = formats.filter(audioOnly ? hasAudio : separateAudio)
  if (!rows.length) return
  const pool = program(rows)
  const lossless = f => +/^(?:flac|alac|pcm)/i.test(f.acodec)
  const pick = pool.sort((a,b) => +separateAudio(b) - +separateAudio(a) || lossless(b) - lossless(a) || number(b.audio_channels) - number(a.audio_channels) ||
    number(b.asr) - number(a.asr) || compare(a.acodec,b.acodec) || number(b.abr) - number(a.abr) || byId(a,b))[0]
  if (!validFormatId(pick.format_id) || formats.filter(f => f?.format_id === pick.format_id).length !== 1) {
    throw Object.assign(new Error('音轨标识不唯一或无效，请重新解析'), { code: 'QUALITY_UNVERIFIED' })
  }
  verifyTrack(pick)
  return pick
}

// Only these extractor scalars cross the re-selection boundary. No URLs,
// credentials, titles or arbitrary keys. Absent and JSON null are equivalent;
// a value disappearing is *not* a wildcard. Do not round frame rates or fold
// codec profiles into the friendly labels used by the panel.
export const selectionKey = Symbol('private yt-dlp selection')
const restrictions = Object.freeze(['has_drm','is_drm','is_preview','is_restricted','is_unavailable'])
const workFields = ['id','extractor_key','availability','live_status']
const trackFields = ['format_id','width','height','fps','vcodec','acodec','ext','container','dynamic_range',
  'bit_depth','vbr','abr','tbr','filesize','asr','audio_channels','language','language_preference',
  'format_note','role','audio_role','is_original','is_dubbed','audio_description','audio_track_id', ...restrictions]

// Reuse the transfer allowlist for the earlier preview → order boundary.
// Include the competing audio rows (which affect automatic selection) and
// top-level inherited attributes. Do not retain rotating media locators.
export function previewFacts(raw) {
  if (!raw) return null
  const row = f => trackFields.map(k => f?.[k] ?? null)
  return [workFields.map(k => raw[k]), row(raw), raw.formats?.map(row)]
}

function project(row, fields) {
  verifyTrack(row)
  return Object.freeze(Object.fromEntries(fields.map(key => {
    const value = row[key] ?? null
    if (value !== null && typeof value !== 'boolean' && !Number.isFinite(value) &&
        !(typeof value === 'string' && value.length <= 2048 && value.isWellFormed())) {
      throw new Error('无法核验所选流的属性，请重新解析')
    }
    return [key, value]
  })))
}

export function freezeSelection(raw, rows, policy) {
  const tracks = Object.freeze(rows.map(row => project(row, trackFields)))
  const listed = Boolean(raw.formats?.length)
  // yt-dlp overlays the chosen single format on its parent. Keep any observed
  // inherited values separate from the catalog. -J overlays the default row,
  // so only for that exact row is the overlay itself known in full.
  const inherited = {}
  if (listed && tracks.length === 1) {
    const top = project(raw, trackFields)
    for (const key of trackFields) if (tracks[0][key] === null && top[key] !== null) inherited[key] = top[key]
  }
  return Object.freeze({ work:project(raw, workFields), listed, policy, tracks, restrictions,
    inherited:Object.freeze(inherited), defaultRow:raw.format_id === tracks[0].format_id })
}

// The two views have different roles: work-level restrictions before the
// merge can be shadowed by a format, and aggregate mux metadata is not proof
// of either track. Project the *actual* requested_formats and the catalog.
export const selectionTemplates = Object.freeze({
  work:`%(.{${[...workFields, ...restrictions, 'format_note']}})j`,
  tracks:`[%(.{id,${trackFields}})j,%(requested_formats.:.{${trackFields}}|[])j,%(formats.:.{${trackFields}}|[])j]`,
})
function agrees(expected, actual, overlay) {
  return actual && Object.keys(expected).every(k => {
    const value = actual[k] ?? null
    if (overlay && Object.hasOwn(overlay.inherited, k) && (overlay.defaultRow || value !== null)) {
      return value === overlay.inherited[k]
    }
    return value === expected[k]
  })
}

export function verifySelection(expected, work, result) {
  verifyTrack(work)
  if (!agrees(expected.work, work) || !Array.isArray(result) || result.length !== 3) return false
  const [selected, split, catalog] = result
  if (selected?.id !== work.id || !Array.isArray(split) || !Array.isArray(catalog)) return false
  verifyTrack(selected)
  const { tracks, listed, policy } = expected
  if (split.length !== (tracks.length === 2 ? 2 : 0) || listed !== Boolean(catalog.length)) return false
  const selectedId = tracks.length === 2 ? tracks.map(t => t.format_id).join('+') : tracks[0].format_id
  if ((selected.format_id ?? null) !== selectedId) return false
  const actual = split.length ? split : [selected]
  for (const [i, row] of actual.entries()) {
    if (!agrees(tracks[i], row, expected)) return false
    if (!listed) continue
    const hits = catalog.filter(f => f?.format_id === row.format_id)
    if (hits.length !== 1 || !agrees(tracks[i], hits[0])) return false
    // A new competing original/language can invalidate an earlier automatic
    // choice. Do not replace a pinned ID with a newly preferred alternative.
    if (i === actual.length - 1 && policy) {
      if (policy === 'embedded') verifyEmbedded(hits[0], catalog)
      else if (!program(catalog.filter(policy === 'audio' ? hasAudio : separateAudio)).includes(hits[0])) return false
    }
  }
  return true
}

// Variant IDs must survive reordering, but not a change of representation.
// Do not use signed URLs, array indices, or rounded display labels as IDs.
export function variantIdentity(rows) {
  const seen = new Map()
  for (const v of rows) {
    const legacyId = v.id
    const id = [legacyId, `${v.width}x${v.pixelHeight}`, v.fps, v.size, v.hdr ?? 0, v.depth ?? 0].join(':')
    if (seen.has(id) && seen.get(id).url !== v.url) {
      throw Object.assign(new Error('画质标识冲突，请重新解析'), { code: 'QUALITY_UNVERIFIED' })
    }
    seen.set(id, { ...v, id, legacyId })
  }
  return [...seen.values()]
}

// Keep precise IDs available even when one UI card represents several rows.
function identified(list, id) {
  const exact = list.filter(v => String(v.id) === String(id))
  const rows = exact.length ? exact : list.filter(v => v.legacyId != null && String(v.legacyId) === String(id))
  return rows.length === 1 ? rows[0] : null
}

export function buildYtdlpVariants(info) {
  const formats = Array.isArray(info?.formats) ? info.formats : []
  const separate = formats.some(separateAudio)
  const out = [], seen = new Set()
  for (const f of rankRenditions(formats)) {
    const height = shortEdge(f), fps = number(f.fps)
    if (!height || !String(f.format_id ?? '').trim()) continue
    const key = JSON.stringify([f.width, f.height, fps, f.vcodec, f.acodec, f.ext, f.vbr, f.dynamic_range, f.bit_depth, f.language, trackRole(f)])
    if (seen.has(key)) continue
    seen.add(key)
    const label = heightLabel(height)
    out.push({
      id: String(f.format_id), qn: height, group: `ytdlp:${height}`, groupLabel: label, label,
      width: number(f.width), pixelHeight:number(f.height), height, fps, codec: codecName(f.vcodec), size: sizeOf(f),
      merge: separate && !hasAudio(f), silent: !separate && f.acodec === 'none',
      ext: f.ext === 'webm' ? 'webm' : 'mp4', bandwidth: 0, vip: false, url: '', backups: [],
    })
  }
  return out
}

/** 是否有视频选择（新 pick.videoId 或旧 pick.videoQn 任一个存在即可）。 */
export function hasVideoPick(pick) {
  const p = pick || {}
  return (p.videoId !== undefined && p.videoId !== null && p.videoId !== '')
    || (p.videoQn !== undefined && p.videoQn !== null && p.videoQn !== '')
}

/**
 * 按 pick 找所选候选：优先唯一 videoId（显式给了但不存在时失败关闭，返回 null）；
 * 其次旧 videoQn（精确 -> 不高于该档中最高的一档）；无选择时回退首项。
 * 无候选返回 null。空 pick 仍返回推荐首项，供旧调用方使用。
 */
export function findPickedVideo(videos, pick) {
  const list = Array.isArray(videos) ? videos : []
  if (!list.length) return null
  const p = pick || {}
  const vid = p.videoId
  if (vid !== undefined && vid !== null && vid !== '') {
    return identified(list, vid)
  }
  const qn = p.videoQn
  if (qn !== undefined && qn !== null && qn !== '') {
    const byQn = list.find((v) => String(v.qn) === String(qn))
    if (byQn) return byQn
    const numeric = Number(qn)
    if (Number.isFinite(numeric)) {
      let byCap = null
      let capQn = -Infinity
      for (const v of list) {
        const q = Number(v.qn ?? v.height)
        if (Number.isFinite(q) && q <= numeric && q > capQn) { byCap = v; capQn = q }
      }
      if (byCap) return byCap
    }
    return null
  }
  return list[0]
}

/**
 * 按 preset / variantId 选择一个候选。`preset` 是上限（不静默升级）：
 * highest 优先平台原档；fhd/hd/sd 取首个 height<=上限的候选；无满足项返回 null。
 * 显式 variantId 优先，未命中返回 null。
 */
export function chooseVariantByPreset(videos, preset = 'highest', variantId = '') {
  const list = Array.isArray(videos) ? videos : []
  if (!list.length) return null
  if (variantId !== undefined && variantId !== null && variantId !== '') {
    return identified(list, variantId)
  }
  if (preset === 'highest') return highestVariant(list)
  const caps = { fhd: 1080, hd: 720, sd: 480 }
  if (!Object.hasOwn(caps, preset)) return null
  for (const v of list) {
    const h = shortEdge(v)
    if (h > 0 && h <= caps[preset]) return v
  }
  return null
}

// Platform recommendations (e.g. an original larger than 1 GB) are a UI
// convenience, not the quality order. Never use arbitrary format IDs as proof.
export function highestVariant(list, source) {
  const original = list.find(v => (source === 'douyin' && /^dy:orig:\d+$/.test(v.id)) ||
    (source === 'xhs' && v.id === 'xhs:origin'))
  if (original) return original
  if (source !== 'douyin') return list[0]
  return list.toSorted((a, b) => shortEdge(b) - shortEdge(a) || (b.fps || 0) - (a.fps || 0) ||
    (b.bandwidth || 0) - (a.bandwidth || 0))[0]
}

export function shortEdge({ width, height }) {
  const w = Number(width), h = Number(height)
  if (!Number.isFinite(h) || h <= 0) return 0
  return Number.isFinite(w) && w > 0 ? Math.min(w, h) : h
}

/** 为多画质/多变体下载生成可读且稳定的文件名片段（不含路径非法字符）。 */
export function qualityFileTag(v) {
  if (!v) return ''
  const parts = []
  const name = String(v.groupLabel || v.label || '').trim()
  if (name) parts.push(name)
  if (Number(v.fps) > 0) parts.push(`${v.fps}fps`)
  if (v.codec) parts.push(String(v.codec))
  if (Number(v.bandwidth) > 0) parts.push(`${Math.round(Number(v.bandwidth) / 1000)}kbps`)
  return parts.join(' ').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
}

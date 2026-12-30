/** Pin one complete UGC DASH edition. Never use the panel's filtered probe,
 * global login state, estimated sizes, backup URLs or muxing/download path. */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { cookieHeader, parseNetscapeCookies } from '../engines/cookies.mjs'
import { checkByte, pinnedHeaders, preflightHeaders, resumePin, resumeBody } from './transport.mjs'
import { bindLengths } from './manifest.mjs'
import { mediaResponse, requestDetail, sourceBody, sourceCheck, sourceIssue, sourceRequest } from './request.mjs'
import { protectedRow, restrictedRow, deniedTargets } from '../engines/quality.mjs'

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const WEB = 'https://www.bilibili.com'
const API = 'https://api.bilibili.com'
const BV = /^BV[0-9A-Za-z]{10}$/
const HEADERS = { 'User-Agent': UA, Referer: WEB + '/', 'Accept-Encoding': 'identity' }
const MiB = 1024 * 1024
const numberId = n => (typeof n === 'number' || typeof n === 'string') && /^[1-9]\d*$/.test(n) && Number.isSafeInteger(+n)
const text = s => typeof s === 'string' && s.isWellFormed() && s.trim().length > 0
const enabled = v => v === true || v === 1 || v === '1'
const object = o => !!o && typeof o === 'object' && !Array.isArray(o)
const check = signal => {
  if (!signal?.aborted) return
  if (signal.reason?.name === 'TimeoutError') throw sourceIssue('manifest', 'timeout')
  fail('ABORTED')
}
class SourceError extends Error {}
function fail(code) {
  const hint = { SOURCE_MISMATCH: 'B 站视频或分 P 与清单不符，请核对链接', SOURCE_RESTRICTED: 'B 站访问受限或仅提供试看',
    QUALITY_UNVERIFIED: '无法确认 B 站画质或音轨，请重新解析', MISSING_REQUIRED: 'B 站视频、音轨或分 P 清单不完整' }
  throw Object.assign(new SourceError(hint[code] || 'Bilibili source unavailable'), { code })
}
function safe(error, signal) {
  check(signal)
  if (error instanceof SourceError || requestDetail(error)) throw error
  if (['ABORTED', 'BUDGET_EXCEEDED', 'SOURCE_MISMATCH', 'SOURCE_RESTRICTED'].includes(error?.code)) fail(error.code)
  fail('SOURCE_UNAVAILABLE')
}

function https(raw, base) {
  if (!text(raw) || raw.length > 8192 || (!base && !/^https:\/\//.test(raw)) || /[\x00-\x20\x7f\\#]/.test(raw)) fail('SOURCE_MISMATCH')
  let u
  try { u = new URL(raw, base) } catch { fail('SOURCE_MISMATCH') }
  if (u.protocol !== 'https:' || u.port || u.username || u.password || u.hash) fail('SOURCE_MISMATCH')
  return u
}

function mediaURL(raw, asset = false) {
  if (!text(raw)) fail('MISSING_REQUIRED')
  // The view API also returns legacy HTTP artwork and scheme-relative subtitles.
  const normalized = raw.startsWith('//') ? 'https:' + raw : asset ? raw.replace(/^http:/, 'https:') : raw
  if (normalized.length > 8192 || !/^https:\/\//.test(normalized) || /[\x00-\x20\x7f\\#]/.test(normalized)) fail('SOURCE_MISMATCH')
  let u
  try { u = new URL(normalized) } catch { fail('SOURCE_MISMATCH') }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash) fail('SOURCE_MISMATCH')
  const host = u.hostname.toLowerCase()
  if (asset) {
    if (u.port || !/^(?:(?:i\d?|aisubtitle|subtitle)\.hdslb\.com|subtitle\.bilibili\.com)$/.test(host)) fail('SOURCE_MISMATCH')
  } else {
    // Bilibili now returns its PCDN edge hosts with explicit non-default ports.
    // Keep the CDN allowlist strict: only the official bilivideo/edge hosts and
    // their known TLS ports are eligible; page and artwork URLs still reject ports.
    const bilivideo = /^(?:[a-z0-9-]+\.)+bilivideo\.(?:com|cn)$/.test(host)
    const edge = /^(?:[a-z0-9-]+\.)*edge\.mountaintoys\.cn$/.test(host)
    const mcdn = /^(?:[a-z0-9-]+\.)+mcdn\.bilivideo\.cn$/.test(host)
    const port = u.port
    const allowedPort = !port || ((edge || mcdn) && (port === '4483' || port === '8082'))
    if (!(bilivideo || edge) || !allowedPort) fail('SOURCE_MISMATCH')
  }
  return u.href
}

// PCDN edge URLs may prepend /v1/resource to the same /upgcxcode path.
// Normalize only that transport prefix; keep the CID-bearing path exact.
function cdnPath(pathname) {
  return pathname.replace(/^\/v1\/resource(?=\/upgcxcode\/)/, '')
}

export function verifyWeakPin(expected, actual) {
  if (expected && actual?.weakTag !== expected) fail('INTEGRITY_FAILED')
}

// Both entry points verify a part at every redirect; only the observation
// entry point additionally restricts its accepted public URL syntax.
export function biliPart(params, previous) {
  if (['cid', 'aid', 'bvid', 'ep_id'].some(k => params.has(k))) fail('SOURCE_MISMATCH')
  if (!params.has('p')) return previous
  const values = params.getAll('p')
  if (values.length !== 1 || !numberId(values[0]) || (previous && previous !== +values[0])) fail('SOURCE_MISMATCH')
  return +values[0]
}

async function resolveSource(input, fetchImpl, signal) {
  if (!text(input)) fail('SOURCE_MISMATCH')
  let current = https(/^(?:BV\w{10}|av\d+)(?:\?|$)/.test(input) ? `${WEB}/video/${input}` : input)
  let part
  for (let hop = 0; hop <= 3; ++hop) {
    check(signal)
    part = biliPart(current.searchParams, part)
    if (/^(?:(?:www|m)\.)?bilibili\.com$/.test(current.hostname)) {
      const id = /^\/video\/(BV[A-Za-z\d]{10}|av\d+)\/?$/.exec(current.pathname)?.[1]
      if (BV.test(id)) return { id: { bvid: id }, part }
      if (numberId(id?.slice(2))) return { id: { aid: +id.slice(2) }, part }
      fail('SOURCE_MISMATCH')
    }
    if (!['b23.tv', 'bili2233.cn'].includes(current.hostname) || !/^\/[A-Za-z0-9_-]{1,64}\/?$/.test(current.pathname) || hop === 3) fail('SOURCE_MISMATCH')
    // Do not forward share-page tracking, authentication or part parameters.
    current.search = ''
    const res = await sourceRequest('short', current.href, { headers: { ...HEADERS }, redirect: 'manual', credentials: 'omit', signal },
      { fetchImpl, exact: true })
    await res.body?.cancel().catch(() => {})
    check(signal)
    if (![301, 302, 303, 307, 308].includes(res.status) || !res.headers.get('location')) throw sourceIssue('short', 'redirect')
    current = https(res.headers.get('location'), current)
  }
}

function lengthOf(headers) {
  const raw = headers.get('content-length')
  if (raw === null) return undefined
  if (!numberId(raw)) fail('INTEGRITY_FAILED')
  return +raw
}

async function request(fetchImpl, url, signal, headers, stage = 'manifest', options = {}) {
  const method = stage === 'pin' ? 'HEAD' : 'GET'
  const media = stage !== 'manifest' && method === 'GET'
  const res = await sourceRequest(stage, url, { headers, signal, method, credentials: 'omit', redirect: 'error' }, { fetchImpl, exact: true })
  try {
    check(signal)
    const unit = res.headers.get('content-range')
    const fullUnit = unit === null ? false : /^bytes 0-(\d+)\/(\d+)$/i.exec(unit.trim())
    // Some PCDN edges return a complete 200 object with a redundant full-range
    // Content-Range header. Accept only that exact, length-confirmed shape.
    const fullRangeOk = options.allowFullRange === true && res.status === 200 && fullUnit
      && +fullUnit[1] + 1 === +fullUnit[2] && res.headers.get('content-length') === fullUnit[2]
    const whole = res.status === 200 && (unit === null || fullRangeOk)
    if ((!whole && !(media && res.status === 206)) || (method === 'GET' && !res.body)
      || !/^identity$/i.test(res.headers.get('content-encoding') ?? 'identity')) fail('INTEGRITY_FAILED')
    return res
  } catch (error) {
    await res.body?.cancel().catch(() => {})
    throw error
  }
}

// Other cookies can legitimately vary by domain and path. Only the login
// cookie identifies an account, and it must agree across the API calls.
export function biliSession(cookie) {
  const ids = cookie.split(';').map(pair => pair.trim()).filter(pair => /^SESSDATA=/i.test(pair))
  if (ids.length > 1) fail('SOURCE_RESTRICTED')
  return ids[0]
}

// Apply per-document and aggregate limits while streaming, including when no
// Content-Length was given. Never attach a remote message or a URL to errors.
function metadata(fetchImpl, signal, cookieFor) {
  let remaining = 4 * MiB
  const identity = biliSession(cookieFor(new URL(API + '/x/web-interface/nav')))
  async function json(url, api = false) {
    if (remaining <= 0) fail('SOURCE_LIMIT')
    const headers = { ...HEADERS, Accept: 'application/json' }
    if (api) {
      const cookie = cookieFor(new URL(url))
      if (biliSession(cookie) !== identity) fail('SOURCE_RESTRICTED')
      if (cookie) headers.Cookie = cookie
    }
    const res = await request(fetchImpl, url, signal, headers)
    const reader = sourceBody(res).getReader()
    try {
      const length = lengthOf(res.headers)
      if (length > Math.min(remaining, 2 * MiB)) fail('SOURCE_LIMIT')
      const chunks = []
      let total = 0
      for (;;) {
        const { value, done } = await reader.read()
        check(signal)
        if (done) break
        total += value.byteLength
        remaining -= value.byteLength
        if (total > 2 * MiB || remaining < 0) fail('SOURCE_LIMIT')
        chunks.push(value)
      }
      if (length && total !== length) fail('INTEGRITY_FAILED')
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)))
    } catch (error) {
      if (error instanceof SourceError || requestDetail(error) || error?.code === 'BUDGET_EXCEEDED') throw error
      throw sourceIssue('manifest', 'invalid')
    } finally { await reader.cancel().catch(() => {}) }
  }
  async function api(path, query, nav = false) {
    const envelope = await json(`${API}${path}${query ? '?' + query : ''}`, true)
    if (!(nav && envelope?.code === -101 && envelope.data?.isLogin === false) && envelope?.code !== 0) {
      throw biliIssue(envelope?.code)
    }
    if (!object(envelope.data)) throw sourceIssue('manifest', 'invalid')
    return envelope.data
  }
  return { api, json, hasSession: Boolean(identity) }
}

export function biliIssue(code) {
  return sourceIssue('manifest', [-101, -102, -104, -403, -412, -509, -352].includes(code) ? 'restricted' : 'invalid')
}

export function verifyBiliLogin(nav, hasSession) {
  if (typeof nav?.isLogin !== 'boolean') throw sourceIssue('manifest', 'loginUnknown')
  if (hasSession && !nav.isLogin) throw sourceIssue('manifest', 'signedOut')
}

async function credentials(config, signal) {
  const manual = config.biliCookie?.trim().replace(/^cookie:\s*/i, '')
  if (manual) return () => manual
  if (config.cookiesFromBrowser && !config.cookieText && !config.cookiesFile) fail('SOURCE_RESTRICTED')
  const jar = config.cookiesFile ? await readFile(config.cookiesFile, { encoding: 'utf8', signal }).catch(() => {
    check(signal)
    throw sourceIssue('manifest', 'credentials')
  }) : config.cookieText
  const rows = parseNetscapeCookies(jar).filter(c => /^(?:api\.)?bilibili\.com$/i.test(c.domain))
  if (rows.some(c => /^SESSDATA$/i.test(c.name)) && !/(?:^|; )SESSDATA=/i.test(cookieHeader(rows, new URL(API + '/x/web-interface/nav')))) fail('SOURCE_RESTRICTED')
  return endpoint => cookieHeader(rows, endpoint)
}

// Same Web API signing convention as the download engine, but keys, fetch and
// credentials live only for this acquisition. No use of the panel's WBI cache.
const MIX = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13]
function signedAPI(api, nav) {
  const key = name => /(?:^|\/)([\da-f]{32})(?:\.|$)/i.exec(nav.wbi_img?.[name])?.[1]
  const img = key('img_url'), sub = key('sub_url')
  if (!img || !sub) throw sourceIssue('manifest', 'invalid')
  const mixin = MIX.map(i => (img + sub)[i]).join('')
  return (endpoint, params) => {
    const q = new URLSearchParams({ ...params, wts: Math.floor(Date.now() / 1000) })
    q.sort()
    const hash = createHash('md5').update(q.toString() + mixin).digest('hex')
    return api('/x/player/wbi/' + endpoint, `${q}&w_rid=${hash}`)
  }
}

export function biliEdition(view, { id, part }, save = false) {
  if (!text(view?.bvid) || !BV.test(view.bvid) || ((!save || view.aid != null) && !numberId(view.aid)) || (id.bvid && id.bvid !== view.bvid) || (id.aid && id.aid !== +view.aid)
    || view.redirect_url || enabled(view.rights?.is_stein_gate) || enabled(view.is_stein_gate)) fail('SOURCE_MISMATCH')
  if (view.state != null && view.state !== 0) fail('SOURCE_RESTRICTED')
  // Legacy single-video downloads may have no pages array. Never use a
  // fallback CID for a different P or a larger listing.
  const pages = save && view.pages == null && part === 1 && (view.videos ?? 1) === 1
    ? [{ page:1, cid:view.cid, duration:view.duration }] : view.pages
  if (!Array.isArray(pages) || !pages.length || ((!save || view.videos != null) && pages.length !== view.videos) ||
    new Set(pages.map(p => +p?.cid)).size !== pages.length || !pages.every((p, i) => p?.page === i + 1 && numberId(p.cid))) {
    fail(save ? 'SOURCE_MISMATCH' : 'MISSING_REQUIRED')
  }
  if (!part && pages.length > 1) fail('SOURCE_MISMATCH')
  const page = pages[(part || 1) - 1]
  // view.cid may identify P1 even when the request names P3, but must belong
  // to the very same listing. Only the selected page supplies the play CID.
  if (!page || (view.cid != null && !pages.some(p => +p.cid === +view.cid))) fail('SOURCE_MISMATCH')
  if ((!save || page.duration != null) && !numberId(page.duration)) fail('MISSING_REQUIRED')
  const source = { bvid: view.bvid, aid: view.aid == null ? undefined : +view.aid, cid: +page.cid, part: page.page,
    expected: page.duration == null ? undefined : +page.duration }
  requireFull(view)
  sameEdition(page, source)
  return source
}

function sameEdition(data, edition) {
  if (!object(data) || (data.cid != null && String(data.cid) !== String(edition.cid))
    || (data.page != null && String(data.page) !== String(edition.part))
    || (data.aid != null && String(data.aid) !== String(edition.aid))
    || (data.bvid != null && data.bvid !== edition.bvid)) fail('SOURCE_MISMATCH')
  requireFull(data)
}

function requireFull(data) {
  // Preserve the channel-specific SourceError and account checks.
  if (protectedRow(data) || ['is_ad','is_live','is_pay_preview'].some(k => enabled(data[k]))) fail('SOURCE_RESTRICTED')
}

function denied(row, nav) {
  return (enabled(row.need_login) && nav.isLogin !== true) || (enabled(row.need_vip)
    && (nav.isLogin !== true || !enabled(nav.vipStatus ?? nav.vip?.status)))
}

function track(row, source, kind, save) {
  sameEdition(row, source)
  if (row.duration != null && (!Number.isFinite(row.duration) || Math.abs(row.duration - source.expected) > 1)) fail('SOURCE_MISMATCH')
  const mime = row.mimeType ?? row.mime_type
  if (mime != null && (!text(mime) || !mime.startsWith(kind + '/'))) fail('SOURCE_MISMATCH')
  if (row.SegmentList || row.segment_list || row.SegmentTemplate || row.segments?.length || row.drm_tech_type) fail('MISSING_REQUIRED')
  if (!numberId(row.id) || (row.size != null && !numberId(row.size))) fail('QUALITY_UNVERIFIED')
  if (row.baseUrl != null && row.base_url != null && row.baseUrl !== row.base_url ||
      row.mimeType != null && row.mime_type != null && row.mimeType !== row.mime_type) fail('SOURCE_MISMATCH')
  const url = mediaURL(row.baseUrl ?? row.base_url)
  const { pathname: rawPathname, searchParams } = new URL(url)
  const pathname = cdnPath(rawPathname)
  const pathId = /^\/upgcxcode\/\d+\/\d+\/(\d+)\//.exec(pathname)?.[1]
  if ((pathId && pathId !== String(source.cid)) || searchParams.getAll('cid').some(id => id !== String(source.cid))) fail('SOURCE_MISMATCH')
  // An observation has no alternates. A permanent download may use only the
  // same representation on another provider CDN, never another path or CID.
  const alternate = row.backupUrl ?? row.backup_url
  const backups = []
  if (save && Array.isArray(alternate)) {
    for (const value of alternate.slice(0, 16)) {
      try {
        const next = new URL(mediaURL(value))
        if (cdnPath(next.pathname) === pathname && next.searchParams.getAll('cid').every(id => id === String(source.cid))) backups.push(next.href)
      } catch { /* an invalid alternative does not identify this rendition */ }
    }
  }
  return { id: +row.id, url, pathname, bytes: +row.size || undefined, rate: numberId(row.bandwidth) ? +row.bandwidth : 0,
    ...(save && { backups, codecProfile:row.codecs }) }
}

function videoCodec(name) {
  if (typeof name !== 'string') return
  if (/^(?:avc1|avc|h264)\b/i.test(name)) return 'AVC'
  if (/^(?:hvc1|hev1|hevc|dvh1|dvhe|h265)\b/i.test(name)) return 'HEVC'
  if (/^(?:av01|av1)\b/i.test(name)) return 'AV1'
}

function video(row, source, save) {
  const candidate = track(row, source, 'video', save)
  const { width, height } = row
  const rate = /^(\d+(?:\.\d+)?)(?:\/(\d+))?$/.exec(row.frameRate ?? row.frame_rate)
  const fps = rate && +rate[1] / +(rate[2] ?? 1)
  if (row.frameRate != null && row.frame_rate != null) {
    const alt = /^(\d+(?:\.\d+)?)(?:\/(\d+))?$/.exec(row.frame_rate)
    if (!alt || fps !== +alt[1] / +(alt[2] ?? 1)) fail('SOURCE_MISMATCH')
  }
  const codecId = ({ 7: 'AVC', 12: 'HEVC', 13: 'AV1' })[+row.codecid]
  const codec = row.codecs ? videoCodec(row.codecs) : codecId
  const unknownFps = save && row.frameRate == null && row.frame_rate == null
  if (!numberId(width) || !numberId(height) || width > 32768 || height > 32768 || (!unknownFps && !(fps > 0 && fps <= 1000))
    || !codec || (codecId && codecId !== codec) || enabled(row.is_upscaled) || enabled(row.is_interpolated)) fail('QUALITY_UNVERIFIED')
  const hdr = [125, 126].includes(candidate.id) || enabled(row.is_hdr)
  // AV1 signals the bit depth explicitly. Do not infer 10-bit just from the
  // HEVC profile (Main 10 also supports coding 8-bit pictures).
  const av1Depth = /^av01\.\d\.\d\d[MH]\.(08|10|12)\b/i.exec(row.codecs)?.[1]
  const eightBit = /^(?:avc1\.(?:42|4d|58|64)[\da-f]{4}|(?:hev1|hvc1)\.1)\b/i.test(row.codecs)
  const depth = row.bit_depth ?? row.bitDepth ?? (av1Depth ? +av1Depth : eightBit ? 8 : undefined)
  if (depth != null && (!numberId(depth) || +depth > 16)) fail('QUALITY_UNVERIFIED')
  return { ...candidate, codec, width: +width, height: +height, pixels: width * height, fps, hdr: +hdr, depth }
}

function audioTracks(dash, source, nav, save) {
  if (dash.audio != null && (!Array.isArray(dash.audio) || dash.audio.length > 64)) fail('QUALITY_UNVERIFIED')
  const rows = (dash.audio || []).map(row => ({ row }))
  for (const key of ['flac', 'dolby']) {
    const branch = dash[key]
    if (branch == null) continue
    if (!object(branch)) fail('QUALITY_UNVERIFIED')
    requireFull(branch)
    if (denied(branch, nav)) continue
    const entries = Array.isArray(branch.audio) ? branch.audio : branch.audio ? [branch.audio] : []
    if (entries.length > 64 || (!entries.length && (enabled(branch.display) || branch.type > 0))) fail('QUALITY_UNVERIFIED')
    rows.push(...entries.map(row => ({ row, branch: key })))
  }
  return rows.map(({ row, branch }) => {
    const candidate = track(row, source, 'audio', save)
    if (denied(row, nav)) fail('SOURCE_RESTRICTED')
    const codec = /^flac$/i.test(row.codecs) ? 'FLAC' : /^(ec-3|eac3)$/i.test(row.codecs) ? 'EAC3'
      : /^(?:mp4a|aac)\b/i.test(row.codecs) || (save && !row.codecs && [30216,30232,30280].includes(candidate.id)) ? 'AAC' : undefined
    if ((branch === 'flac' && codec !== 'FLAC') || (branch === 'dolby' && codec !== 'EAC3')) fail('QUALITY_UNVERIFIED')
    // The UGC profile defines these IDs as renditions of the programme. New
    // unlabelled IDs might instead be additional languages or commentary.
    if (!row.role && !row.audio_role && !enabled(row.is_original)
      && ![30216, 30232, 30280, 30250, 30251].includes(candidate.id)) fail('QUALITY_UNVERIFIED')
    if ((row.role != null && row.audio_role != null && row.role !== row.audio_role) ||
        (row.lang != null && row.language != null && row.lang !== row.language)) fail('SOURCE_MISMATCH')
    const role = row.role ?? row.audio_role ?? (enabled(row.is_original) ? 'original' : 'main')
    const lang = row.lang ?? row.language ?? ''
    if (!codec || !['main', 'original', 'dub', 'dubbed', 'commentary', 'background'].includes(role)
      || (enabled(row.is_original) && role !== 'original') || (role === 'original' && row.is_original === false)
      || typeof lang !== 'string' || !/^[A-Za-z0-9_-]{0,40}$/.test(lang)) fail('QUALITY_UNVERIFIED')
    return { ...candidate, role, lang, codec, lossless: +(codec === 'FLAC'), channels: row.channels,
      sampling: row.sample_rate ?? row.sampleRate ?? row.samplingRate, depth: row.bit_depth ?? row.bitDepth }
  })
}

// Compare bandwidth only *within* a codec. A pairwise sort which sometimes
// compares bandwidth and sometimes IDs is not transitive for three candidates.
function best(rows, specs) {
  for (const key of specs) {
    if (rows.length === 1 || rows.every(r => r[key] == null)) continue
    if (rows.some(r => r[key] == null || !Number.isFinite(+r[key]) || +r[key] < 0)) fail('QUALITY_UNVERIFIED')
    const max = Math.max(...rows.map(r => +r[key]))
    rows = rows.filter(r => +r[key] === max)
  }
  const winners = new Map()
  for (const row of rows) {
    const prev = winners.get(row.codec)
    if (prev && (!row.rate || !prev.rate)) fail('QUALITY_UNVERIFIED')
    if (!prev || row.rate > prev.rate || (row.rate === prev.rate && row.id > prev.id)) winners.set(row.codec, row)
  }
  return [...winners.values()].sort((a, b) => b.id - a.id || a.codec.localeCompare(b.codec))[0]
}

function chooseAudio(rows, play) {
  if (play.has_audio === false || play.dash.has_audio === false) {
    if (rows.length || enabled(play.has_audio) || enabled(play.dash.has_audio)) fail('SOURCE_MISMATCH')
    return
  }
  const original = rows.filter(a => a.role === 'original')
  const program = original.length ? original : rows.filter(a => a.role === 'main')
  if (!program.length) fail('MISSING_REQUIRED')
  if (new Set(program.map(a => a.lang)).size !== 1) fail('QUALITY_UNVERIFIED')
  if (!program.some(a => a.lossless) && new Set(program.map(a => a.codec)).size > 1
    && program.some(a => !numberId(a.channels))) fail('QUALITY_UNVERIFIED')
  return best(program, ['lossless', 'channels', 'sampling', 'depth'])
}

// One choice of edition and tracks; separate credentials, HTTP sessions and
// permissions. Saving may retain legacy incomplete listings for explicit
// selection; never use those exceptions as evidence for observation.
export async function biliManifest(signed, source, nav, save = false) {
  const { bvid, cid } = source
  const expected = new Map(), seen = new Map(), requested = new Set()
  let qn = 127, duration
  let accessMarked = false, anonymousExcluded = false
  // fnval requests DASH plus HDR, 4K, Dolby audio/video, 8K and AV1. A missing
  // advertised representation is a gap, not a reason to choose the next tier.
  for (;;) {
    if (requested.has(qn) || requested.size >= Math.min(16, Math.max(4, expected.size + 1))) fail('QUALITY_UNVERIFIED')
    requested.add(qn)
    const play = await signed('playurl', { bvid, cid, qn, fnval: 4048, fnver: 0, fourk: 1, platform: 'pc' })
    sameEdition(play, source)
    const { dash, accept_quality: tiers = save ? [] : undefined, support_formats: formats = [] } = play
    if (denied(play, nav) || dash && denied(dash, nav)) fail('SOURCE_RESTRICTED')
    if (save && !dash && !play.drm_tech_type && requested.size === 1) return { videos: [], audios: [] }
    if (!Array.isArray(dash?.video) || !dash.video.length || play.durl?.length || play.durls?.length || dash.periods?.length
      || dash.segments?.length || play.drm_tech_type) fail('MISSING_REQUIRED')
    sameEdition(dash, source)
    if ([play, dash].some(p => enabled(p.has_more) || enabled(p.multi_audio) || p.audio_tracks?.length || p.audio_list?.length || p.audio_groups?.length)
      || !Array.isArray(tiers) || (!save && !tiers.length) || tiers.length > 64 || !Array.isArray(formats) || formats.length > 64
      || dash.video.length > 128) fail('QUALITY_UNVERIFIED')
    accessMarked ||= formats.some(format => format && typeof format === 'object'
      && ['need_login', 'need_vip', 'need_pay', 'is_preview'].some(key => Object.hasOwn(format, key)))
    if ((!save || play.timelength != null) && !numberId(play.timelength) ||
        (!save || dash.duration != null) && !numberId(dash.duration)) fail('SOURCE_MISMATCH')
    const seconds = play.timelength != null ? play.timelength / 1000 : source.expected
    if (duration && seconds !== duration || Math.abs(seconds - source.expected) > 1 ||
        dash.duration != null && Math.abs(+dash.duration - seconds) > 1) fail('SOURCE_MISMATCH')
    duration = seconds
    const excluded = new Set()
    for (const tier of [...tiers, ...(play.quality == null ? [] : [play.quality])]) {
      if (!numberId(tier)) fail('QUALITY_UNVERIFIED')
      if (!expected.has(+tier)) expected.set(+tier, new Set())
    }
    for (const format of formats) {
      if (!numberId(format?.quality) || (format.codecs != null && (!Array.isArray(format.codecs) || format.codecs.length > 16))) fail('QUALITY_UNVERIFIED')
      requireFull(format)
      const id = +format.quality
      if (denied(format, nav)) { excluded.add(id); continue }
      if (!expected.has(id)) expected.set(id, new Set())
      for (const name of format.codecs || []) {
        const codec = videoCodec(name)
        if (!codec) fail('QUALITY_UNVERIFIED')
        expected.get(id).add(codec)
      }
    }
    const videos = dash.video.map(row => video(row, source, save))
    const audios = audioTracks(dash, source, nav, save)
    if (videos.some((v, i) => excluded.has(v.id) || denied(dash.video[i], nav))) fail('SOURCE_RESTRICTED')
    // Never stitch manifests: each follow-up must still contain the same prior
    // representations. Signed query rotation alone does not change the path.
    const current = new Map()
    for (const { url, backups, ...row } of [...videos, ...audios]) {
      const key = [row.id, row.codec, row.role, row.lang, row.fps, row.rate].join(':')
      const proof = JSON.stringify(row)
      if (current.has(key) && current.get(key) !== proof) fail('SOURCE_MISMATCH')
      current.set(key, proof)
    }
    for (const [id, proof] of seen) if (current.get(id) !== proof) fail('SOURCE_MISMATCH')
    for (const [id, proof] of current) seen.set(id, proof)
    const strictCodecs = nav.isLogin === true || accessMarked
    if (accessMarked && anonymousExcluded) fail('QUALITY_UNVERIFIED')
    const missingTier = ([id, codecs]) => !excluded.has(id) && (!videos.some(v => v.id === id)
      || strictCodecs && [...codecs].some(codec => !videos.some(v => v.id === id && v.codec === codec)))
    let missing = [...expected].find(missingTier)
    // Newer playurl responses omit need_login/need_vip markers while still
    // advertising every tier. For an anonymous caller, confirm each missing
    // tier with its own qn request; only a tier that remains absent after that
    // request is treated as unavailable. Never drop an unqueried lower tier.
    // Signed-in callers remain strict.
    while (missing && nav.isLogin !== true && !accessMarked && requested.has(missing[0])) {
      excluded.add(missing[0])
      anonymousExcluded = true
      missing = [...expected].find(missingTier)
    }
    if (missing) { qn = missing[0]; continue }
    bindLengths(videos, 'bytes')
    bindLengths(audios, 'bytes')
    const selected = best(videos, ['pixels', 'fps', 'hdr', 'depth'])
    const audio = chooseAudio(audios, play)
    if (save) return { selected, audio, videos, audios }
    const maxFps = Math.max(...videos.map(v => v.fps))
    const quality = `DASH ${selected.id} ${selected.codec} ${selected.width}×${selected.height} 标称 ${+selected.fps.toFixed(3)}fps`
      + `${selected.hdr ? ' HDR' : ''}，授权清单优先画幅、帧率、动态范围及同编码质量`
      + (maxFps > selected.fps ? `，未取较小画幅 ${+maxFps.toFixed(3)}fps` : '')
      + (audio ? `；${audio.id} ${audio.codec} ${audio.role === 'original' ? '原声' : '主轨，原声身份未证实'}` : '；平台明确无音轨')
    return { selected, audio, quality, duration }
  }
}

function sidecarStatus(error, signal) {
  check(signal)
  return error?.code === 'SOURCE_RESTRICTED' ? 'restricted' : 'failed'
}

async function context(view, source, signed, json, signal, missing) {
  const result = { chapters: [], captions: [] }
  for (const [field, value] of Object.entries({ title: view.title, author: view.owner?.name, description: view.desc })) {
    if (text(value)) result[field] = value
    else missing.push(`${field}:${value === '' ? 'absent' : 'unknown'}`)
  }
  if (numberId(view.pubdate) && view.pubdate < 8640000000000) result.published = new Date(+view.pubdate * 1000).toISOString()
  else missing.push('published:unknown')
  let player
  try {
    const { aid, cid } = source
    player = await signed('v2', { aid, cid })
    sameEdition(player, source)
  } catch (error) {
    const state = sidecarStatus(error, signal)
    missing.push(`captions:${state}`, `chapters:${state}`)
    return result
  }
  const chapters = player.view_points
  if (!Array.isArray(chapters)) missing.push('chapters:unknown')
  else if (!chapters.length) missing.push('chapters:absent')
  else if (chapters.some(restrictedRow)) missing.push('chapters:restricted')
  else if (chapters.length > 4096 || !chapters.every(c => Number.isFinite(c?.from) && c.from >= 0 && text(c.content)
    && (c.to == null || (Number.isFinite(c.to) && c.to > c.from)))) missing.push('chapters:failed')
  else result.chapters = chapters.map(c => ({ start: c.from, ...(c.to == null ? {} : { end: c.to }), text: c.content }))
  const tracks = player.subtitle?.subtitles
  if (restrictedRow(player.subtitle) || enabled(player.subtitle?.need_login_subtitle) || enabled(player.need_login_subtitle)) missing.push('captions:restricted')
  else if (!Array.isArray(tracks)) missing.push('captions:unknown')
  else if (!tracks.length) missing.push('captions:absent')
  else {
    const locked = row => restrictedRow(row) || enabled(row?.need_login_subtitle)
    const blocked = deniedTargets(tracks,locked)
    let cues = 0
    if (tracks.length > 16) missing.push('captions:limited')
    for (const [i, t] of tracks.slice(0, 16).entries()) {
      const id = `S${i + 1}`
      try {
        sameEdition(t, source)
        if (locked(t) || !text(t.subtitle_url) || blocked(t.subtitle_url) || blocked(mediaURL(t.subtitle_url,true))) fail('SOURCE_RESTRICTED')
        const lang = t.lan
        if (typeof lang !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(lang)) fail('SOURCE_UNAVAILABLE')
        const subtitle = await json(mediaURL(t.subtitle_url, true))
        sameEdition(subtitle, source)
        const { body } = subtitle
        if (restrictedRow(subtitle) || Array.isArray(body) && body.some(restrictedRow)) fail('SOURCE_RESTRICTED')
        if (!Array.isArray(body) || !body.length || cues + body.length > 60000 || !body.every(e => Number.isFinite(e?.from) && e.from >= 0
          && Number.isFinite(e.to) && e.to > e.from && text(e.content))) fail('SOURCE_UNAVAILABLE')
        cues += body.length
        const kind = /^ai-/i.test(lang) || t.ai_type > 0 ? 'auto' : t.ai_type === 0 && t.type === 0 ? 'manual' : 'unknown'
        result.captions.push({ id, item: 1, lang, kind, events: body.map(e => ({ start: e.from, end: e.to, text: e.content })) })
      } catch (error) { missing.push(`${id}:${sidecarStatus(error, signal)}`) }
    }
  }
  return result
}

// HEAD is a budget/identity check, not the transfer. Only the exact frozen
// endpoint can be opened. The acquiring service counts and probes actual bytes.
async function resource({ url, bytes }, fetchImpl, signal, deadline, kind) {
  const headers = { ...HEADERS, Origin: WEB }
  const host = new URL(url).hostname.toLowerCase()
  const pcdn = /(?:^|\.)(?:edge\.mountaintoys\.cn|mcdn\.bilivideo\.cn)$/.test(host)
  let head
  let pinWeakTag
  if (pcdn) {
    // Some PCDN edge endpoints do not implement HEAD reliably. For those
    // official edge hosts only, use a strict one-byte Range GET preflight.
    const probe = await sourceRequest('pin', url, {
      headers: { ...headers, Range: 'bytes=0-0' }, signal: deadline,
      method: 'GET', credentials: 'omit', redirect: 'error',
    }, { fetchImpl, exact: true })
    try {
      const meta = preflightHeaders(probe, kind, { method: 'GET', allowMissingTag: true })
      await checkByte(probe, deadline)
      pinWeakTag = meta.weakTag
      const pinHeaders = new Headers({ 'content-length': String(meta.bytes), 'content-type': meta.mime })
      if (meta.etag) pinHeaders.set('etag', meta.etag)
      head = new Response(null, { status: 200, headers: pinHeaders })
    } catch (error) {
      if (signal?.aborted || error?.code === 'ABORTED' || error?.code === 'CANCELLED' ||
          error instanceof SourceError || requestDetail(error)) throw error
      fail('INTEGRITY_FAILED')
    } finally {
      await probe.body?.cancel().catch(() => {})
    }
  } else {
    head = await request(fetchImpl, url, deadline, headers, 'pin')
    await head.body?.cancel()
  }
  const length = lengthOf(head.headers)
  if (bytes && length && bytes !== length) fail('INTEGRITY_FAILED')
  bytes ??= length
  const tag = head.headers.get('etag')
  const etag = /^"[\x21\x23-\x7e]{1,256}"$/.test(tag) ? tag : undefined
  const md5 = head.headers.get('content-md5')
  if (!bytes || md5 != null && !/^[a-zA-Z0-9+/]{22}==$/.test(md5)) fail('INTEGRITY_FAILED')
  const proof = resumePin(head, kind, bytes)
  async function open(readerSignal, resume) {
    const active = AbortSignal.any([signal, readerSignal].filter(Boolean))
    let res
    try {
      res = await request(fetchImpl, url, active, { ...headers, ...(etag ? { 'If-Match': etag } : {}) }, kind === 'video' ? 'transfer' : kind, { allowFullRange: pcdn })
      if (pcdn && res.status === 200) {
        if (res.headers.has('content-range')) {
          const clean = new Headers(res.headers)
          clean.delete('content-range')
          res = mediaResponse(res, res.body, Object.fromEntries(clean))
        }
        let verified
        try { verified = pinnedHeaders(res, kind, 'media', undefined, !etag) } catch { fail('INTEGRITY_FAILED') }
        const expectedMime = (head.headers.get('content-type') || '').trim().toLowerCase()
        if (verified.mime !== expectedMime || verified.bytes !== bytes || (etag && verified.etag !== etag)) fail('INTEGRITY_FAILED')
        verifyWeakPin(pinWeakTag, verified)
      }
      let outputHeaders = res.headers
      if (res.status === 206) {
        // No Range request: this is the already-approved complete object.
        // One complete response, never stitching unvalidated ranges.
        let prior, current
        try {
          prior = preflightHeaders(head, kind, { method: 'HEAD', allowMissingTag: !etag })
          current = pinnedHeaders(res, kind, 'media', undefined, !etag)
        } catch { fail('INTEGRITY_FAILED') }
        verifyWeakPin(pinWeakTag, current)
        if (current.bytes !== bytes || etag && current.etag !== prior.etag || current.mime !== prior.mime) fail('INTEGRITY_FAILED')
        outputHeaders = { 'content-length': String(bytes), 'content-type': prior.mime, ...(etag && { etag }) }
      }
      const actual = lengthOf(res.headers)
      if ((bytes && actual && bytes !== actual) || (etag && etag !== res.headers.get('etag'))
        || /^(?:text\/|application\/(?:json|xml|vnd\.apple\.mpegurl))/i.test(res.headers.get('content-type') || '')) fail('INTEGRITY_FAILED')
      const actualMd5 = res.headers.get('content-md5')
      if (md5 && actualMd5 && md5 !== actualMd5) fail('INTEGRITY_FAILED')
      const input = resumeBody(res, kind, proof, resume, Range => request(fetchImpl, url, active,
        { ...headers, 'If-Match': etag, Range }, kind === 'video' ? 'transfer' : kind))
      if (!etag || md5 || actualMd5 || res.status === 206 || input !== res.body) {
        const digest = md5 || actualMd5 ? createHash('md5') : null
        let received = 0
        const body = input.pipeThrough(new TransformStream({
          transform(chunk, ctl) {
            received += chunk.byteLength
            if (received > bytes) sourceCheck('INTEGRITY_FAILED')
            digest?.update(chunk); ctl.enqueue(chunk)
          },
          flush() { if (received !== bytes || (digest && digest.digest('base64') !== (md5 || actualMd5))) sourceCheck('INTEGRITY_FAILED') },
        }))
        return mediaResponse(res, body, outputHeaders)
      }
      return res
    } catch (error) {
      await res?.body?.cancel().catch(() => {})
      safe(error, active)
    }
  }
  const version = createHash('sha256').update(JSON.stringify([kind, url, bytes, etag, md5])).digest('hex')
  return { resource: Object.freeze({ bytes, version, open, canResume: !!proof }), etag: etag ?? md5 }
}

export async function planBili(url, { signal, config = {}, fetchImpl = globalThis.fetch } = {}) {
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(60000)].filter(Boolean))
    const target = await resolveSource(url, fetchImpl, deadline)
    const cookieFor = await credentials(config, deadline)
    const { api, json, hasSession } = metadata(fetchImpl, deadline, cookieFor)
    const view = await api('/x/web-interface/view', new URLSearchParams(target.id))
    const source = biliEdition(view, target)
    const nav = await api('/x/web-interface/nav', '', true)
    verifyBiliLogin(nav, hasSession)
    const signed = signedAPI(api, nav)
    const { selected, audio, quality, duration } = await biliManifest(signed, source, nav)
    const main = await resource(selected, fetchImpl, signal, deadline, 'video')
    const sound = audio && await resource(audio, fetchImpl, signal, deadline, 'audio')
    const missing = []
    const extra = await context(view, source, signed, json, signal, missing)
    if (text(view.pic)) {
      try { extra.cover = (await resource({ url: mediaURL(view.pic, true) }, fetchImpl, signal, deadline, 'image')).resource }
      catch (error) { missing.push(`cover:${sidecarStatus(error, signal)}`) }
    } else missing.push(view.pic === '' ? 'cover:absent' : 'cover:unknown')
    check(signal)
    // A snapshot identifier, not proof that a future request would yield the
    // same bytes. Only local fingerprints at commit can identify actual bytes.
    const key = [source, duration, quality, selected.pathname, main.resource.bytes, main.etag, audio?.pathname, sound?.resource.bytes, sound?.etag]
    const version = `cid-${source.cid}-${createHash('sha256').update(JSON.stringify(key)).digest('hex')}`
    return {
      platform: 'bilibili', sourceId: source.bvid, part: source.part, version, ...extra, missing,
      items: [{ kind: 'video', object: main.resource, duration, quality, width: selected.width, height: selected.height,
        expected: { codec: { AVC: 'h264', HEVC: 'hevc', AV1: 'av1' }[selected.codec], hdr: !!selected.hdr,
          fps: selected.fps, depth: selected.depth, audio: audio && { codec: audio.codec.toLowerCase(),
            channels: audio.channels, rate: audio.sampling, depth: audio.depth } },
        // DASH membership proves a common edit but not identical sample origins.
        ...(sound ? { audio: sound.resource, audioState: 'separate' } : { audioState: 'absent' }) }],
    }
  } catch (error) { safe(error, signal) }
}

/**
 * 统一采集层：把三个来源整合成一个"素材模型"。
 *
 *   ┌─ 原生引擎（抄自 dsh-media-downloader, MIT）
 *   │    B站：WBI 签名 + DASH（多画质 / 多编码 / 独立音轨）
 *   │    抖音：移动端分享页 SSR + 匿名 ttwid（无水印）
 *   │    小红书：移动端 SSR + xsec_token（图文原图）
 *   ├─ yt-dlp（抄自 dsh-yt-downloader 的通用能力）→ 其余 1000+ 站点
 *   └─ 无头浏览器（抄自 dsh-media-grabber, MIT）→ 前两者都拿不到时的兜底
 *
 * info 保留探测与理解所需的原始信息；面板、工具和下载计划都使用 info.assets。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { normalizeProxy } from '../settings.mjs'
import { bindDetails } from '../sources/manifest.mjs'
import { forwardMeasurement } from './media-meta.mjs'
import { parseNetscapeCookies } from './cookies.mjs'
import * as bili from './bili.mjs'
import { looksLikeDouyin, douyinProbe, setVisitorCookies, startDouyinDownload } from './douyin.mjs'
import { looksLikeXhs, xhsProbe, startXhsDownload } from './xhs.mjs'
import { resolveMedia as grabberResolve } from './grabber/resolve.js'
import { DEFAULTS as GRABBER_DEFAULTS } from './grabber/config.js'

/** Status checks must not change the active account or flatten path-specific cookies. */
export function configuredCookie(cfg) {
  if (cfg.biliCookie) return bili.navCookie(cfg.biliCookie)
  try {
    const text = cfg.cookiesFile ? readFileSync(cfg.cookiesFile, 'utf8') : cfg.cookieText
    return bili.navCookie('', parseNetscapeCookies(text))
  } catch {
    return ''
  }
}

let preparation = 0

export function clearCredentials() {
  ++preparation
  bili.setCookie('')
  bili.setProxy('')
  setVisitorCookies()
}

/** The external jar is read-only. Only the two engines' scoped rows survive this call. */
export async function prepare(cfg, signal) {
  signal?.throwIfAborted()
  const ticket = ++preparation
  const { cookiesFile = '', biliCookie = '', cookiesFromBrowser = '' } = cfg
  const proxy = normalizeProxy(cfg.proxy)
  let text = cfg.cookieText || ''
  if (cookiesFile) {
    try {
      text = await readFile(cookiesFile, { encoding: 'utf8', signal: signal ?? undefined })
    } catch (error) {
      signal?.throwIfAborted()
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        if (ticket === preparation) clearCredentials()
        throw new Error('无法读取 Cookie 文件，请检查文件及目录权限')
      }
      text = ''
    }
  }
  signal?.throwIfAborted()
  if (ticket !== preparation) throw new Error('登录状态已变更，请重新解析')
  // Include contents: replacing a jar in place must also invalidate late network replies.
  const source = createHash('sha256').update(JSON.stringify([cookiesFile, biliCookie, cookiesFromBrowser, proxy])).update(text).digest('hex')
  const rows = parseNetscapeCookies(text)
  bili.setCookie(biliCookie, rows, source)
  bili.setProxy(proxy)
  setVisitorCookies(rows, source, Boolean(cookiesFile || text))
}

/** 给引擎的返回结果补上统一素材模型。 */
export function decorate(info, source) {
  if (!info) return info
  info.source = source
  // 图片统一成 {id,label,url}；历史/个别引擎可能回字符串 URL，这里兜底。
  const images = (Array.isArray(info.images) ? info.images : []).map((i, idx) => (typeof i === 'string'
    ? { id: `img${idx + 1}`, label: `图 ${idx + 1}`, url: i }
    : { id: String(i?.id || `img${idx + 1}`), label: i?.label || `图 ${idx + 1}`, url: String(i?.url || '') }
  )).filter((i) => i.url)
  const covers = (Array.isArray(info.covers) ? info.covers : [])
    .filter((c) => c && c.url)
    .map((c) => ({ id: String(c.id || 'c'), label: c.label || '封面', url: c.url }))
  for (const u of [info.cover, info.up?.face, ...covers.map((x) => x.url), ...images.map((x) => x.url)]) {
    try { if (u) bili.registerImage(u) } catch { /* ignore */ }
  }
  const videos = (info.videos || []).map((v) => ({
    id: String(v.id ?? v.qn ?? v.height ?? ''),
    ...(v.legacyId != null && { legacyId: v.legacyId }),
    ...(v.synthetic && { synthetic: true }),
    qn: v.qn ?? v.height ?? 0,
    group: String(v.group ?? v.qn ?? v.height ?? ''),
    groupLabel: v.groupLabel || v.label || `${v.height || v.qn || ''}P`,
    label: v.label || `${v.height || v.qn || ''}P`,
    height: Number(v.height) || 0, // qn 是平台编号，不能作为像素高度。
    width: Number(v.width || 0),
    ...(v.pixelHeight && { pixelHeight:Number(v.pixelHeight) }),
    ...forwardMeasurement(v),
    fps: Number(v.fps || 0),
    codec: v.codec || '',
    bandwidth: v.bandwidth || 0,
    size: Number(v.size || 0),
    vip: Boolean(v.vip),
    url: v.url || '',
    backups: v.backups || [],
    merge: v.merge,
    silent: v.silent === true,
    ext: v.ext,
  }))
  const audios = (info.audios || []).map((a) => ({
    id: String(a.id ?? ''),
    ...(a.codec && { codec: a.codec }),
    label: a.label || '',
    kbps: a.kbps || 0,
    size: Number(a.size || 0),
    vip: Boolean(a.vip),
    url: a.url || '',
    backups: a.backups || [],
  }))
  const cover = info.cover || (covers[0] && covers[0].url) || (images[0] && images[0].url) || ''
  info.cover = cover
  info.covers = covers
  info.images = images
  info.assets = {
    source,
    title: info.title || '',
    author: info.up?.name || '',
    avatar: info.up?.face || '',
    duration: Number(info.duration) || 0,
    cover,
    videos,
    audios,
    covers,
    images,
    hasVideo: videos.length > 0,
    hasImages: images.length > 0,
  }
  return info
}

/** 原生平台探测（B站 / 抖音 / 小红书）。不匹配返回 null。 */
export async function nativeProbe(url, opts = {}) {
  const text = String(url || '').trim()
  if (!text) return null
  if (bili.looksLikeBilibili(text)) {
    const info = await bili.probe(text, opts.signal)
    return decorate(info, 'bilibili')
  }
  if (looksLikeDouyin(text)) {
    const info = await douyinProbe(text, opts)
    return decorate(info, 'douyin')
  }
  if (looksLikeXhs(text)) {
    const info = await xhsProbe(text, opts)
    return decorate(info, 'xhs')
  }
  return null
}

/** 浏览器兜底通道（抄自 dsh-media-grabber）。 */
export async function browserProbe(url, cfg, signal = null) {
  const opts = {
    ...GRABBER_DEFAULTS,
    browserPath: cfg.browserPath || '',
    timeoutMs: 20000,
    browserTimeoutMs: Number(cfg.browserTimeoutMs) || 25000,
    ...(signal ? { signal } : {}),
  }
  const r = await grabberResolve(url, opts)
  // 转成引擎兼容的结构
  const videos = r.video ? [{
    id: '0', qn: 0, label: '视频', height: 0, codec: '', url: r.video,
    backups: [], bandwidth: 0, vip: false,
  }] : []
  const info = {
    source: 'browser',
    id: r.id || '',
    title: r.title || '未命名',
    duration: 0,
    cover: r.cover || '',
    // 无视频的图集里，第一张图就是封面；不要再列成单独勾选的「封面」，避免与图片重复
    covers: r.video && r.cover ? [{ id: 'cover', label: '封面', url: r.cover }] : [],
    // 视频作品的 og:image 只是封面，不重复当成「图文图片」；只有无视频时才是图集
    images: (r.video ? [] : (r.images || [])).map((u, i) => ({ id: `img${i + 1}`, label: `图 ${i + 1}`, url: u })),
    videos,
    audios: [],
    notes: r.notes || [],
    up: { name: r.author || '', face: '' },
    headers: r.headers || {},
    webpage: r.finalUrl || url,
  }
  return bindDetails(decorate(info, 'browser'), { singleVideo: r.singleVideo === true, engine: r.engine })
}

export function startNativeDownload(plan, outDir, afterTransfer) {
  const req = { plan, outDir, afterTransfer }
  if (plan.source === 'douyin') return startDouyinDownload(req)
  if (plan.source === 'xhs') return startXhsDownload(req)
  if (plan.source === 'bilibili') return bili.startDownload(req)
  throw new Error('不支持的原生下载来源')
}

// 兼容原生引擎调用者；所有来源共用同一任务表。
export { cancelJob as cancelEngineJob, listJobs as listEngineJobs } from '../jobs.mjs'

/** 图片代理（带白名单校验，见 bili.mjs）。 */
export { fetchImage as fetchRemoteImage } from './bili.mjs'

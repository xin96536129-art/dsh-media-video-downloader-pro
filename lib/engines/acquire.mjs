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
 * 所有引擎都输出同一个结构：info 保留引擎原始字段（下载函数直接吃），
 * info.assets 是统一素材清单（给面板和工具用）。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, copyFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { STATE_ROOT, COOKIE_FILE as STATE_COOKIE_FILE } from './paths.mjs'
import { parseNetscapeCookies } from './cookies.mjs'
import * as bili from './bili.mjs'
import { looksLikeDouyin, douyinProbe, startDouyinDownload } from './douyin.mjs'
import { looksLikeXhs, xhsProbe, startXhsDownload } from './xhs.mjs'
import { resolveMedia as grabberResolve } from './grabber/resolve.js'
import { DEFAULTS as GRABBER_DEFAULTS } from './grabber/config.js'

/** 把 Cookie 文件里 B 站域名的 cookie 拼成请求头。 */
function biliCookieFromFile(file) {
  if (!file || !existsSync(file)) return ''
  try {
    return parseNetscapeCookies(readFileSync(file, 'utf8'))
      .filter((c) => c.name && /(^|\.)bilibili\.com$/i.test(c.domain))
      .filter((c) => !c.expires || c.expires > Date.now() / 1000)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ')
  } catch {
    return ''
  }
}

/** 每次探测/下载前，把配置同步给各引擎。 */
export async function prepare(cfg, ffmpegHint) {
  await mkdir(STATE_ROOT, { recursive: true })

  // 引擎们（抖音/登录/下载）读的是 STATE_ROOT/cookies.txt；把配置里的 cookie 文件同步过去。
  // 同一路径不重复 copy；配置为空/文件不存在时清掉旧的镜像，避免已失效的登录态复活。
  const configured = String(cfg.cookiesFile || '').trim()
  if (configured) {
    if (resolve(configured) !== resolve(STATE_COOKIE_FILE)) {
      if (existsSync(configured)) {
        try { await copyFile(configured, STATE_COOKIE_FILE) } catch { /* ignore */ }
      } else {
        try { await rm(STATE_COOKIE_FILE, { force: true }) } catch { /* ignore */ }
      }
    }
  } else {
    try { await rm(STATE_COOKIE_FILE, { force: true }) } catch { /* ignore */ }
  }

  const cookie = String(cfg.biliCookie || '') || biliCookieFromFile(STATE_COOKIE_FILE)
  bili.setCookie(cookie)
  const rawProxy = String(cfg.proxy || '').trim()
  bili.setProxy(rawProxy && !/^[a-z]+:\/\//i.test(rawProxy) ? 'http://' + rawProxy : rawProxy)
  // ffmpegPath 允许填 exe 或所在目录；bili.findFfmpeg 只认可执行文件，这里统一成 exe。
  let hint = String(ffmpegHint || cfg.ffmpegPath || '').trim()
  if (hint) {
    try {
      if (statSync(hint).isDirectory()) hint = join(hint, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
    } catch { /* 保留原值，让 findFfmpeg 自己尝试 PATH */ }
  }
  const ffmpeg = await bili.findFfmpeg(hint).catch(() => null)
  return { cookie, ffmpeg }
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
    qn: v.qn ?? v.height ?? 0,
    group: String(v.group ?? v.qn ?? v.height ?? ''),
    groupLabel: v.groupLabel || v.label || `${v.height || v.qn || ''}P`,
    label: v.label || `${v.height || v.qn || ''}P`,
    height: Number(v.height || v.qn || 0),
    width: Number(v.width || 0),
    fps: Number(v.fps || 0),
    codec: v.codec || '',
    bandwidth: v.bandwidth || 0,
    size: Number(v.size || 0),
    vip: Boolean(v.vip),
    url: v.url || '',
    backups: v.backups || [],
    merge: v.merge,
    ext: v.ext,
  }))
  const audios = (info.audios || []).map((a) => ({
    id: String(a.id ?? ''),
    label: a.label || '',
    kbps: a.kbps || 0,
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
    const target = await bili.expandBiliShort(text)
    const info = await bili.probe(target)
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
    qn: 0, label: '视频', height: 0, codec: '', url: r.video,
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
  return decorate(info, 'browser')
}

/** 启动原生引擎下载。返回 publicJob。 */
export async function startNativeDownload(url, info, pick, { outDir, ffmpeg }) {
  const req = { url, outDir, pick: pick || {}, ffmpeg }
  if (info.source === 'douyin') return startDouyinDownload(req, { info })
  if (info.source === 'xhs') return startXhsDownload(req, { info })
  return bili.startDownload(req, { info })
}

/** 取消下载任务（bili 引擎的 job 表）。 */
export function cancelEngineJob(id) {
  return bili.cancelJob(id)
}

/** 引擎任务表。 */
export function listEngineJobs() {
  return bili.listJobs()
}

/** 图片代理（带白名单校验，见 bili.mjs）。 */
export async function fetchRemoteImage(url) {
  return bili.fetchImage(url)
}

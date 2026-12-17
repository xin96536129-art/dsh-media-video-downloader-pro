/**
 * dsh-media-video-downloader-pro — 视频理解插件
 *
 * 依赖并复用 dsh-yt-downloader 的既有能力：
 *   - 自带 vendored yt-dlp（经 PYTHONPATH 调用）
 *   - Python / ffmpeg / 代理探测逻辑
 *   - engines/quality.mjs 的 yt-dlp 多画质候选展开与选择
 *
 * 本插件新增的部分：
 *   - 抽帧（直链 ffmpeg -ss 定位，或 yt-dlp --download-sections 回落）
 *   - 宫格拼图（ffmpeg xstack，带时间戳）
 *   - 定点放大（修正小字误读）
 *   - 会话状态表 / 证据包
 *   - 抖音等 yt-dlp 解析不了的站点：接受浏览器拿到的直链
 */

import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import {
  mkdir, readFile, readdir, stat, writeFile, rm, rename, utimes,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import {
  prepare as prepareEngines, decorate, nativeProbe, browserProbe,
  startNativeDownload, cancelEngineJob, listEngineJobs,
  fetchRemoteImage,
} from './engines/acquire.mjs'
import * as bili from './engines/bili.mjs'
import { encodeQrSvg } from './engines/qr.mjs'
import { cookieHeaderFromJar, parseNetscapeCookies, stripCookiesForDomain } from './engines/cookies.mjs'
import { streamResponseToFile } from './engines/stream.mjs'
import { pickFolder } from './folder-picker.mjs'
import { buildYtdlpVariants, chooseVariantByPreset, codecName, findPickedVideo, hasVideoPick } from './engines/quality.mjs'
import { parseFrameRate } from './engines/media-meta.mjs'

export const name = 'dsh-media-video-downloader-pro'
export const inject = ['tools', 'webServer']

/* ------------------------------------------------------------------ */
/* 路径常量                                                            */
/* ------------------------------------------------------------------ */

const HOME = homedir()
const DSH_HOME = process.env.DSH_HOME || join(HOME, '.dsh')
const PROFILE = process.env.DSH_PROFILE || 'desktop'
const STATE_DIR = join(DSH_HOME, 'video-lens')
const CONFIG_PATH = join(STATE_DIR, 'config.json')
// 默认放系统临时目录；测试可通过 VLENS_WORK_DIR 指向隔离目录（避免清理到真实会话的工作目录）
const WORK_DIR = process.env.VLENS_WORK_DIR || join(tmpdir(), 'dsh-media-video-downloader-pro')
/** 面板用的同源 HTTP 前缀 */
const API_PREFIX = '/api/video-lens'

/** 本插件自己是自带 yt-dlp 的：vendor/ 随包分发。 */
const SELF_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SELF_VENDOR = join(SELF_ROOT, 'vendor')

/** 兼容：老版本复用 dsh-yt-downloader 的 vendor；两者都在时优先用自己的。 */
const YTD_PLUGIN_DIR = join(DSH_HOME, 'profiles', PROFILE, 'node_modules', 'dsh-yt-downloader')

const DEFAULT_CONFIG = {
  cookiesFile: '',
  cookiesFromBrowser: '',
  proxy: '',
  ffmpegPath: '',   // ffmpeg 可执行文件目录（可选）
  ytdlpPath: '',    // 自定义 yt-dlp（可选，默认用 yt-downloader 的 vendor）
  downloadDir: join(HOME, 'Downloads', 'video-lens'),
  maxFrames: 120,
  minFrames: 6,
  sheetCanvas: 1536,
  sheetCells: 9,
  jpegQuality: 3,
  workTtlHours: 24,
  biliCookie: '',
  browserPath: '',
  browserTimeoutMs: 25000,
}

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function textBlock(text) {
  return [{ type: 'text', text }]
}

/** 杀子进程（Windows 上连带子进程树，避免 yt-dlp 留下 ffmpeg）。 */
function killChildTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    try {
      const k = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      k.on('error', () => { try { child.kill() } catch { /* ignore */ } })
      return
    } catch { /* fall through */ }
  }
  try { child.kill('SIGKILL') } catch { /* ignore */ }
}

function run(cmd, args, timeout = 60000, envOverride = null, signal = null) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: -1, stdout: '', stderr: '[aborted]' })
      return
    }
    const env = envOverride || process.env
    let child
    try {
      child = spawn(cmd, args, { windowsHide: true, env })
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String(e?.message ?? e) })
      return
    }
    let out = ''
    let err = ''
    let done = false
    const onAbort = () => { if (!done) killChildTree(child) }
    signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      killChildTree(child)
      cleanup()
      resolve({ code: -9, stdout: out, stderr: err + '\n[timeout]' })
    }, timeout)
    child.stdout?.on('data', (d) => { out += d.toString() })
    child.stderr?.on('data', (d) => { err += d.toString() })
    child.on('error', (e) => {
      if (done) return
      done = true
      cleanup()
      resolve({ code: -1, stdout: out, stderr: String(e?.message ?? e) })
    })
    child.on('close', (code) => {
      if (done) return
      done = true
      cleanup()
      resolve({ code: code ?? -1, stdout: out, stderr: err })
    })
  })
}

function cleanError(text) {
  return String(text || '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-1)[0] || ''
}

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

let configCache = null

async function loadConfig() {
  try {
    const raw = await readFile(CONFIG_PATH, 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (parsed && typeof parsed === 'object') {
      const merged = { ...DEFAULT_CONFIG, ...parsed }
      // 旧版本可能把 downloadDir 存成空/相对路径；这里兜底回默认，避免 /history、下载直接 500
      if (typeof merged.downloadDir !== 'string' || !merged.downloadDir.trim() || !isAbsolute(merged.downloadDir)) {
        merged.downloadDir = DEFAULT_CONFIG.downloadDir
      }
      // 旧配置里的非法数值也归一化（旧 writeSettings 不校验；sheetCells=0 会让 buildSheets 死循环）
      for (const [k, [lo, hi]] of Object.entries(NUMERIC_SETTINGS)) {
        const n = Number(merged[k])
        merged[k] = Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : DEFAULT_CONFIG[k]
      }
      if (Number(merged.minFrames) > Number(merged.maxFrames)) {
        merged.minFrames = DEFAULT_CONFIG.minFrames
        merged.maxFrames = DEFAULT_CONFIG.maxFrames
      }
      configCache = merged
      return configCache
    }
  } catch { /* 用默认 */ }
  configCache = { ...DEFAULT_CONFIG }
  return configCache
}

/* ------------------------------------------------------------------ */
/* Python / ffmpeg / 代理（移植自 dsh-yt-downloader）                   */
/* ------------------------------------------------------------------ */

let pythonPath = null

async function findPython() {
  if (pythonPath !== null) return pythonPath
  const candidates = []
  const appdata = process.env.APPDATA
  if (appdata) {
    const uvRoot = join(appdata, 'uv', 'python')
    try {
      const entries = await readdir(uvRoot, { withFileTypes: true })
      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse()
      for (const dir of dirs) candidates.push(join(uvRoot, dir, process.platform === 'win32' ? 'python.exe' : 'python'))
    } catch { /* 没装 uv */ }
  }
  candidates.push(join(HOME, '.local', 'bin', process.platform === 'win32' ? 'python.exe' : 'python'))
  candidates.push('python')
  candidates.push('python3')

  for (const c of candidates) {
    if (c !== 'python' && c !== 'python3' && !existsSync(c)) continue
    const r = await run(c, ['-c', 'import sys; print(sys.version_info[0])'], 15000)
    if (r.code === 0 && r.stdout.trim().startsWith('3')) {
      pythonPath = c
      return c
    }
  }
  return ''
}

/** 解析出真正可用的 yt-dlp：自定义路径 → 自带 vendor（Python 模块）→ PATH 可执行文件。 */
let ytdlpResolved = null

async function resolveYtdlp() {
  if (ytdlpResolved) return ytdlpResolved
  const cfg = await loadConfig()
  if (cfg.ytdlpPath && existsSync(cfg.ytdlpPath)) {
    ytdlpResolved = { kind: 'binary', path: cfg.ytdlpPath, vendor: '' }
    return ytdlpResolved
  }
  // 优先本插件自带的 vendor/（随包分发，删掉其它插件也不影响）
  for (const vendor of [SELF_VENDOR, join(YTD_PLUGIN_DIR, 'vendor')]) {
    if (existsSync(join(vendor, 'yt_dlp', '__main__.py'))) {
      const py = await findPython()
      if (py) {
        ytdlpResolved = { kind: 'module', path: py, vendor }
        return ytdlpResolved
      }
    }
  }
  // 注意：vendor/bin/yt-dlp.exe 是不可靠的 uv trampoline，不要回退到它；没有 Python 时
  // 只接受 PATH 上能实际跑通 `--version` 的 yt-dlp。
  const r = await run(process.platform === 'win32' ? 'where' : 'which', ['yt-dlp'], 10000)
  const bin = r.code === 0 ? r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] : ''
  if (bin) {
    const check = await run(bin, ['--version'], 20000)
    if (check.code === 0 && check.stdout.trim()) {
      ytdlpResolved = { kind: 'binary', path: bin, vendor: '' }
      return ytdlpResolved
    }
  }
  ytdlpResolved = { kind: 'none', path: '', vendor: '' }
  return ytdlpResolved
}

function ytdlpEnv(resolved) {
  const env = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONWARNINGS: 'ignore',
  }
  if (resolved.vendor) {
    env.PYTHONPATH = resolved.vendor + (process.env.PYTHONPATH ? delimiter + process.env.PYTHONPATH : '')
  }
  return env
}

function ytdlpInvocation(resolved, extraArgs) {
  const args = resolved.kind === 'module'
    ? ['-m', 'yt_dlp', ...extraArgs]
    : [...extraArgs]
  return { cmd: resolved.path, args, env: ytdlpEnv(resolved) }
}

let proxyCache = null
let proxyCacheAt = 0

async function readSystemProxy() {
  if (process.platform !== 'win32') {
    const env = process.env
    const server = (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '').trim()
    return { enabled: server !== '', server }
  }
  const r = await run('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], 10000)
  if (r.code !== 0) return { enabled: false, server: '' }
  const enableMatch = r.stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i)
  const serverMatch = r.stdout.match(/ProxyServer\s+REG_SZ\s+(\S+)/i)
  const enabled = enableMatch !== null && parseInt(enableMatch[1], 16) === 1
  const server = serverMatch !== null ? serverMatch[1] : ''
  return { enabled: enabled && server !== '', server }
}

function normalizeProxy(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return ''
  if (/^[a-z]+:\/\//i.test(raw)) return raw
  return 'http://' + raw
}

async function resolveProxy() {
  const cfg = await loadConfig()
  const now = Date.now()
  if (proxyCache !== null && now - proxyCacheAt < 30000) return proxyCache
  let result = { url: '', source: 'none' }
  if (cfg.proxy) {
    result = { url: normalizeProxy(cfg.proxy), source: 'manual' }
  } else {
    const system = await readSystemProxy()
    if (system.enabled) result = { url: normalizeProxy(system.server), source: 'system' }
  }
  proxyCache = result
  proxyCacheAt = now
  return result
}

let ffmpegDir = null
let ffprobePathCache = null

async function findFfmpeg() {
  if (ffmpegDir !== null) return ffmpegDir
  const cfg = await loadConfig()
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  // ffmpegPath 允许填可执行文件本身或所在目录；两种都接受。
  const dirs = [
    cfg.ffmpegPath,
    join(HOME, '.pyffmpeg', 'bin'),
    join(SELF_VENDOR, 'bin'),
    join(YTD_PLUGIN_DIR, 'vendor', 'bin'),
  ].filter(Boolean)
  for (const cand of dirs.flatMap((p) => [p, join(p, exe)])) {
    try {
      if (existsSync(cand) && statSync(cand).isFile()) {
        ffmpegDir = cand
        return ffmpegDir
      }
    } catch { /* 跳过不可访问的候选 */ }
  }
  const r = await run(process.platform === 'win32' ? 'where' : 'which', [exe.replace(/\.exe$/, '')], 10000)
  const bin = r.code === 0 ? r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] : ''
  ffmpegDir = bin || ''
  return ffmpegDir
}

async function findFfprobe() {
  if (ffprobePathCache !== null) return ffprobePathCache
  const ff = await findFfmpeg()
  if (!ff) { ffprobePathCache = ''; return '' }
  const probe = join(dirname(ff), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
  if (existsSync(probe)) { ffprobePathCache = probe; return probe }
  const r = await run(process.platform === 'win32' ? 'where' : 'which', ['ffprobe'], 10000)
  ffprobePathCache = r.code === 0 ? (r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '') : ''
  return ffprobePathCache
}

/* ------------------------------------------------------------------ */
/* yt-dlp 基础参数（移植自 dsh-yt-downloader 的 ytdlpBaseArgs）          */
/* ------------------------------------------------------------------ */

async function ytdlpBaseArgs() {
  const cfg = await loadConfig()
  const proxy = await resolveProxy()
  const args = ['--no-colors', '--no-warnings', '--newline']
  if (proxy.url) args.push('--proxy', proxy.url)
  if (cfg.cookiesFromBrowser) args.push('--cookies-from-browser', cfg.cookiesFromBrowser)
  else if (cfg.cookiesFile && existsSync(cfg.cookiesFile)) args.push('--cookies', cfg.cookiesFile)
  args.push('--extractor-retries', '6', '--retry-sleep', '2')
  return args
}

/* ------------------------------------------------------------------ */
/* 探测                                                                */
/* ------------------------------------------------------------------ */

async function probeByYtdlp(url, signal = null) {
  const resolved = await resolveYtdlp()
  if (resolved.kind === 'none') {
    return {
      ok: false,
      message: '找不到可用的 yt-dlp：请确认插件 vendor 完整且系统有 Python 3，或在配置里指定 ytdlpPath。',
    }
  }
  const base = await ytdlpBaseArgs()
  const { cmd, args, env } = ytdlpInvocation(resolved, [
    ...base, '--dump-single-json', '--no-playlist', url,
  ])
  const r = await run(cmd, args, 120000, env, signal)
  if (r.code !== 0) {
    return { ok: false, message: `yt-dlp 解析失败：${cleanError(r.stderr) || '未知错误'}` }
  }
  let info
  try {
    info = JSON.parse(r.stdout.trim().split('\n').slice(-1)[0])
  } catch {
    return { ok: false, message: 'yt-dlp 返回的不是合法 JSON' }
  }
  const qualities = buildYtdlpVariants(info)
  let ytdlpDuration = Number(info.duration) || 0
  let hasAudio = false
  /* 直链 / 某些 generic 页面：yt-dlp 只给顶层 url 而没有可用的 formats 高度信息。
     这里补一条「原画」档位，否则面板会 probe 成功却一个可下载项都没有。 */
  if (qualities.length === 0 && info.url && /^https?:\/\//i.test(String(info.url))) {
    const ext = String(info.ext || info.video_ext || '').toLowerCase()
    if (['mp4', 'webm', 'mkv', 'mov', 'm4v', 'flv', 'ts', '3gp'].includes(ext)) {
      let height = Number(info.height) || 0
      let fps = Number(info.fps) || 0
      // yt-dlp 对直链文件通常不给 duration/height：用 ffprobe 补，避免 understand 只抽 1 帧
      const st = await probeByStream(String(info.url), '', '', signal).catch(() => null)
      if (st?.ok) {
        height = height || Number(st.qualities?.[0]?.height) || 0
        fps = fps || Number(st.qualities?.[0]?.fps) || 0
        if (!ytdlpDuration) ytdlpDuration = Number(st.duration) || 0
      }
      qualities.push({
        id: String(info.format_id || 'best'),
        height,
        fps,
        codec: codecName(info.vcodec),
        label: height ? `${height}p` : `${ext.toUpperCase()} 原画`,
        size: Number(info.filesize_approx || info.filesize) || 0,
        merge: false,
        ext: ext === 'webm' ? 'webm' : 'mp4',
      })
    }
  }
  /* 纯音频源（SoundCloud / 播客 / 直链 mp3 等）：没有视频格式，但 tool 的 download mode:"audio" 仍可用。
     不能让 universalProbe 把它当“无素材”丢掉（否则会回退到拿不到音频的浏览器通道）。 */
  if (qualities.length === 0) {
    const list = Array.isArray(info.formats) ? info.formats : []
    hasAudio = list.some((f) => f && f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
    if (!hasAudio && info.url) {
      const ae = String(info.ext || info.video_ext || '').toLowerCase()
      if (['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'wma'].includes(ae)) hasAudio = true
    }
  }
  return {
    ok: true,
    source: 'yt-dlp',
    id: String(info.id || ''),
    title: String(info.title || ''),
    uploader: String(info.uploader || info.channel || ''),
    duration: ytdlpDuration,
    platform: detectPlatform(url),
    cover: String(info.thumbnail || ''),
    webpage: String(info.webpage_url || url),
    hasSubtitles: Boolean(
      (info.subtitles && Object.keys(info.subtitles).length) ||
      Object.keys(info.automatic_captions || {}).length,
    ),
    hasAudio,
    qualities,
  }
}

/** 直链模式：用 ffprobe 拿到时长与分辨率。 */
async function probeByStream(streamUrl, referer, extraHeaders, signal = null) {
  const ffprobe = await findFfprobe()
  if (!ffprobe) return { ok: false, message: '找不到 ffprobe，无法探测直链' }
  const cfg = await loadConfig()
  const hdrs = buildHeaders(referer, extraHeaders, cfg)
  const args = ['-v', 'error', '-show_entries', 'format=duration:stream=width,height,codec_name,avg_frame_rate', '-of', 'json']
  if (hdrs) args.push('-headers', hdrs)
  args.push(streamUrl)
  const r = await run(ffprobe, args, 60000, null, signal)
  if (r.code !== 0) return { ok: false, message: `ffprobe 探测失败：${cleanError(r.stderr)}` }
  let j
  try { j = JSON.parse(r.stdout) } catch { return { ok: false, message: 'ffprobe 返回非法 JSON' } }
  const vs = (j.streams || []).find((s) => Number(s.width) > 0) || {}
  const dur = Number(j.format?.duration) || 0
  return {
    ok: true,
    source: 'stream',
    id: `stream-${Date.now()}`,
    title: '（直链视频）',
    uploader: '',
    duration: dur,
    platform: 'stream',
    hasSubtitles: false,
    qualities: [{
      id: 'stream',
      height: Number(vs.height) || 0,
      fps: parseFrameRate(vs.avg_frame_rate),
      codec: String(vs.codec_name || ''),
      label: Number(vs.height) ? `${vs.height}p` : '未知',
      size: 0,
      merge: false,
      ext: 'mp4',
    }],
  }
}

function detectPlatform(url) {
  const u = String(url || '').toLowerCase()
  if (u.includes('douyin') || u.includes('iesdouyin')) return 'douyin'
  if (u.includes('bilibili') || u.includes('b23.tv')) return 'bilibili'
  if (u.includes('youtube') || u.includes('youtu.be')) return 'youtube'
  if (u.includes('tiktok')) return 'tiktok'
  if (u.includes('xiaohongshu') || u.includes('xhslink')) return 'xiaohongshu'
  return 'generic'
}

function defaultReferer(url) {
  const p = detectPlatform(url)
  if (p === 'douyin') return 'https://www.douyin.com/'
  if (p === 'bilibili') return 'https://www.bilibili.com/'
  if (p === 'youtube') return 'https://www.youtube.com/'
  if (p === 'tiktok') return 'https://www.tiktok.com/'
  if (p === 'xiaohongshu') return 'https://www.xiaohongshu.com/'
  return ''
}

function buildHeaders(referer, extraHeaders, cfg) {
  const lines = []
  let ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
  if (referer) lines.push(`Referer: ${referer}`)
  if (extraHeaders && typeof extraHeaders === 'string') {
    for (const line of extraHeaders.split('\n')) {
      const t = line.trim()
      if (!t || !t.includes(':')) continue
      if (/^referer:/i.test(t)) continue
      if (/^user-agent:/i.test(t)) { ua = t; continue }
      lines.push(t)
    }
  }
  // 默认 UA 是裸值；ffmpeg 的 -headers 需要完整的 `User-Agent: ...` 头行
  lines.push(/^user-agent:/i.test(ua) ? ua : `User-Agent: ${ua}`)
  return lines.join('\r\n') + '\r\n'
}

/** 把 Netscape cookies 文件转成 ffmpeg 的 Cookie 头（只取匹配域名的）。 */
async function cookieHeaderFor(cfg, host) {
  if (!cfg.cookiesFile || !existsSync(cfg.cookiesFile)) return ''
  try {
    return cookieHeaderFromJar(await readFile(cfg.cookiesFile, 'utf8'), host)
  } catch {
    return ''
  }
}

/* ------------------------------------------------------------------ */
/* 抽帧                                                                */
/* ------------------------------------------------------------------ */

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

function planFrames(duration, cfg, requestedInterval) {
  const dur = Math.max(1, Number(duration) || 1)
  let interval = Number(requestedInterval) > 0 ? Number(requestedInterval) : Math.round(dur / 50)
  interval = Math.max(2, interval)
  let count = Math.floor(dur / interval)
  if (count > cfg.maxFrames) {
    interval = Math.ceil(dur / cfg.maxFrames)
    count = Math.floor(dur / interval)
  }
  if (count < cfg.minFrames) {
    interval = Math.max(1, Math.floor(dur / cfg.minFrames))
    count = Math.floor(dur / interval)
  }
  count = Math.max(1, Math.min(count, cfg.maxFrames))
  const times = []
  for (let i = 0; i < count; i += 1) {
    const t = Math.min(Math.max(0, dur - 1), Math.floor(interval / 2 + i * interval))
    if (!times.includes(t)) times.push(t)
  }
  return { interval, times }
}

async function grabFromDirect(streamUrl, times, outDir, cfg, referer, extraHeaders, signal = null) {
  const ff = await findFfmpeg()
  if (!ff) return { ok: false, times: [], reason: '找不到 ffmpeg' }
  await mkdir(outDir, { recursive: true })
  const hdrs = buildHeaders(referer, extraHeaders, cfg)
  let host = ''
  try { host = new URL(streamUrl).hostname } catch { /* ignore */ }
  const cookie = await cookieHeaderFor(cfg, host)
  const headerBlock = cookie ? `${hdrs}Cookie: ${cookie}\r\n` : hdrs

  const done = []
  const failed = []
  for (const t of times) {
    if (signal?.aborted) break
    const out = join(outDir, `f${String(t).padStart(5, '0')}.jpg`)
    if (existsSync(out)) { done.push(t); continue }
    const r = await run(ff, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-headers', headerBlock,
      '-ss', String(t), '-i', streamUrl,
      '-frames:v', '1', '-q:v', String(cfg.jpegQuality), out,
    ], 90000, null, signal)
    if (r.code === 0 && existsSync(out)) done.push(t)
    else failed.push(t)
  }
  return {
    ok: done.length > 0, times: done, failed, mode: 'seek',
    reason: signal?.aborted ? '已取消' : (done.length ? '' : '直链抽帧全部失败'),
  }
}

/** 下载低清代理片，再从本地抽帧。理解不需要高画质，这个又快又稳。 */
async function grabByProxy(url, times, outDir, cfg, duration, signal = null) {
  if (signal?.aborted) return { ok: false, times: [], reason: '已取消' }
  const resolved = await resolveYtdlp()
  if (resolved.kind === 'none') return { ok: false, times: [], reason: '找不到 yt-dlp' }
  const ff = await findFfmpeg()
  if (!ff) return { ok: false, times: [], reason: '找不到 ffmpeg' }
  await mkdir(outDir, { recursive: true })

  const proxyPath = join(outDir, 'proxy.mp4')
  if (!existsSync(proxyPath)) {
    // 长视频压到 360p，短视频 480p，兼顾体积与可读性
    const maxH = (Number(duration) || 0) > 1800 ? 360 : 480
    const base = await ytdlpBaseArgs()
    const { cmd, args, env } = ytdlpInvocation(resolved, [
      ...base, '--no-playlist',
      '-f', `bv*[height<=${maxH}]/b[height<=${maxH}]/b`,
      '--merge-output-format', 'mp4',
      '-o', proxyPath,
      url,
    ])
    const r = await run(cmd, args, 1800000, env, signal)
    if (signal?.aborted) {
      try { await rm(proxyPath, { force: true }); await rm(proxyPath + '.part', { force: true }) } catch { /* ignore */ }
      return { ok: false, times: [], reason: '已取消' }
    }
    if (r.code !== 0 || !existsSync(proxyPath)) {
      // yt-dlp 失败可能留下 .part / 半截文件；删掉，避免下次 existsSync 把坏文件当成品
      try { await rm(proxyPath, { force: true }); await rm(proxyPath + '.part', { force: true }) } catch { /* ignore */ }
      return { ok: false, times: [], reason: `代理片下载失败：${cleanError(r.stderr)}` }
    }
  }

  const done = []
  const failed = []
  for (const t of times) {
    if (signal?.aborted) break
    const out = join(outDir, `f${String(t).padStart(5, '0')}.jpg`)
    if (existsSync(out)) { done.push(t); continue }
    const r = await run(ff, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-ss', String(t), '-i', proxyPath,
      '-frames:v', '1', '-q:v', String(cfg.jpegQuality), out,
    ], 60000, null, signal)
    if (r.code === 0 && existsSync(out)) done.push(t)
    else failed.push(t)
  }
  return {
    ok: done.length > 0, times: done, failed, mode: 'proxy',
    reason: signal?.aborted ? '已取消' : (done.length ? '' : '本地抽帧全部失败'),
  }
}

async function grabBySegments(url, times, outDir, cfg, signal = null) {
  if (signal?.aborted) return { ok: false, times: [], reason: '已取消' }
  const resolved = await resolveYtdlp()
  if (resolved.kind === 'none') return { ok: false, times: [], reason: '找不到 yt-dlp' }
  const ff = await findFfmpeg()
  if (!ff) return { ok: false, times: [], reason: '找不到 ffmpeg' }
  const base = await ytdlpBaseArgs()
  await mkdir(outDir, { recursive: true })
  const done = []
  for (const t of times) {
    if (signal?.aborted) break
    const segDir = join(outDir, `seg${t}`)
    await mkdir(segDir, { recursive: true })
    const { cmd, args, env } = ytdlpInvocation(resolved, [
      ...base, '--no-playlist',
      '--download-sections', `*${t}-${t + 2}`,
      '-f', 'bv*[height<=1080]/b',
      '-o', join(segDir, 'seg.%(ext)s'),
      url,
    ])
    const r = await run(cmd, args, 120000, env, signal)
    if (r.code !== 0) continue
    const files = await readdir(segDir).catch(() => [])
    const vf = files.find((f) => /\.(mp4|mkv|webm|flv)$/i.test(f))
    if (!vf) continue
    const out = join(outDir, `f${String(t).padStart(5, '0')}.jpg`)
    const r2 = await run(ff, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', join(segDir, vf), '-frames:v', '1', '-q:v', String(cfg.jpegQuality), out,
    ], 60000, null, signal)
    if (r2.code === 0 && existsSync(out)) done.push(t)
  }
  return { ok: done.length > 0, times: done, reason: signal?.aborted ? '已取消' : (done.length ? '' : '分段抽帧全部失败') }
}

/* ------------------------------------------------------------------ */
/* 宫格（ffmpeg xstack）                                               */
/* ------------------------------------------------------------------ */

const FONT_CANDIDATES = [
  'C:/Windows/Fonts/arial.ttf',
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/segoeui.ttf',
  '/System/Library/Fonts/Helvetica.ttc',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
]

async function imageSize(file) {
  const ffprobe = await findFfprobe()
  if (!ffprobe) return null
  const r = await run(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file,
  ], 20000)
  if (r.code !== 0) return null
  const m = r.stdout.trim().match(/(\d+)\s*,\s*(\d+)/)
  if (!m) return null
  return { w: Number(m[1]), h: Number(m[2]) }
}

async function buildSheets(frameItems, outDir, cfg) {
  const ff = await findFfmpeg()
  if (!ff) return []
  const list = frameItems.slice().sort((a, b) => a.t - b.t)
  if (list.length === 0) return []

  const per = cfg.sheetCells
  const side = Math.round(Math.sqrt(per))

  // 按视频实际宽高比建格子：避免正方形格子把 16:9 画面压成大块黑边
  const firstSize = await imageSize(list[0].path)
  const aspect = firstSize && firstSize.w > 0 ? firstSize.h / firstSize.w : 9 / 16
  // JPEG(yuv420) 要求宽高为偶数：奇数格高（如图文 3:4 → 512×683）会让 scale+pad 失败，
  // 失效时 buildSheets 会静默回退到原始大图，xstack 按大图布局拼出尺寸错乱的宫格。
  const cellW = Math.max(2, Math.floor(cfg.sheetCanvas / side / 2) * 2)
  const cellH = Math.max(72, Math.round(cellW * aspect / 2) * 2)

  const font = FONT_CANDIDATES.find((f) => existsSync(f))
  const sheets = []

  for (let s = 0; s * per < list.length; s += 1) {
    const chunk = list.slice(s * per, s * per + per)
    const rows = Math.ceil(chunk.length / side)

    const prepared = []
    for (const fr of chunk) {
      // 缩放并补到精确格子尺寸（保比例，留最少黑边）
      const basePath = join(outDir, `b_${fr.t}.jpg`)
      const baseVf = `scale=${cellW}:${cellH}:force_original_aspect_ratio=decrease,pad=${cellW}:${cellH}:(ow-iw)/2:(oh-ih)/2:black`
      const r0 = await run(ff, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', fr.path, '-vf', baseVf, '-q:v', String(cfg.jpegQuality), basePath,
      ])
      let stamped = r0.code === 0 && existsSync(basePath) ? basePath : fr.path

      if (font) {
        // 两处必须转义，否则 ffmpeg 滤镜解析失败：
        //   1) Windows 盘符冒号  C:/ -> C\:/
        //   2) text 里的冒号     00:52 -> 00\:52
        const fontEscaped = font.replace(/\\/g, '/').replace(/:/g, '\\:')
        const labelRaw = fr.label || fmtTime(fr.t)
        const labelEscaped = String(labelRaw).replace(/:/g, '\\:')
        const outPath = join(outDir, `p_${fr.t}.jpg`)
        const draw = `,drawtext=fontfile='${fontEscaped}':text='${labelEscaped}':x=10:y=8:fontsize=${Math.max(16, Math.round(cellH / 10))}:fontcolor=yellow:box=1:boxcolor=black@0.65:boxborderw=5`
        const r1 = await run(ff, [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-i', stamped, '-vf', `${baseVf}${draw}`, '-q:v', String(cfg.jpegQuality), outPath,
        ])
        if (r1.code === 0 && existsSync(outPath)) stamped = outPath
      }
      prepared.push(stamped)
    }

    // 只铺实际需要的格子行数（末页不满则少铺一行）
    const slots = rows * side
    while (prepared.length < slots) prepared.push('')

    const args = ['-y', '-hide_banner', '-loglevel', 'error']
    const inputs = []
    const layout = []
    for (let i = 0; i < slots; i += 1) {
      const rr = Math.floor(i / side)
      const cc = i % side
      if (prepared[i]) {
        args.push('-i', prepared[i])
      } else {
        args.push('-f', 'lavfi', '-i', `color=c=black:s=${cellW}x${cellH}:d=1`)
      }
      inputs.push(`[${i}:v]`)
      layout.push(`${cc * cellW}_${rr * cellH}`)
    }
    const flt = `${inputs.join('')}xstack=inputs=${slots}:layout=${layout.join('|')}:fill=black`
    const sheetPath = join(outDir, `sheet${String(s + 1).padStart(2, '0')}.jpg`)
    args.push('-filter_complex', flt, '-frames:v', '1', '-q:v', String(cfg.jpegQuality), sheetPath)
    const r = await run(ff, args, 120000)
    if (r.code === 0 && existsSync(sheetPath)) {
      sheets.push({ index: s + 1, path: sheetPath, times: chunk.map((f) => f.t), cellW, cellH })
    }
  }
  return sheets
}

/* ------------------------------------------------------------------ */
/* 状态表                                                              */
/* ------------------------------------------------------------------ */

function stateFile(sessionKey) {
  const safe = String(sessionKey || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
  return join(STATE_DIR, `state-${safe}.json`)
}

async function loadState(sessionKey) {
  try {
    const raw = await readFile(stateFile(sessionKey), 'utf8')
    const j = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (j && typeof j === 'object' && j.videos && typeof j.videos === 'object') return j
  } catch { /* ignore */ }
  return { videos: {} }
}

async function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
  try { await rename(tmp, file) } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

async function saveState(sessionKey, state) {
  const file = stateFile(sessionKey)
  if (!state || !state.videos || Object.keys(state.videos).length === 0) {
    // 没有记录了就把 state 文件删掉，避免会话文件越积越多
    try { await rm(file, { force: true }) } catch { /* ignore */ }
    return
  }
  await mkdir(STATE_DIR, { recursive: true })
  await writeJsonAtomic(file, state)
}

/* ------------------------------------------------------------------ */
/* 下载队列（面板用；带实时进度）                                        */
/* ------------------------------------------------------------------ */

const PROGRESS_RE = /\[download\]\s+([\d.]+)%\s+of\s+~?\s*([\d.]+\s*\w+)(?:\s+at\s+([\d.]+\s*\w+\/s))?(?:\s+ETA\s+([\d:]+))?/

function parseProgressLine(line) {
  const m = PROGRESS_RE.exec(line)
  if (!m) return null
  return { percent: Number(m[1]) || 0, total: m[2] || '', speed: m[3] || '', eta: m[4] || '' }
}

/** 扫描下载目录：跨会话可见的根源——读磁盘，不读会话状态。 */
async function listDownloads(limit) {
  const cfg = await loadConfig()
  const root = cfg.downloadDir
  if (!existsSync(root)) return []
  const exts = ['.mp4', '.mkv', '.webm', '.m4a', '.mp3', '.flv', '.mov', '.jpg', '.jpeg', '.png', '.webp']
  const out = []
  async function walk(dir, depth) {
    if (depth > 2) return
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) { await walk(full, depth + 1); continue }
      if (!e.isFile()) continue
      const low = e.name.toLowerCase()
      if (!exts.some((x) => low.endsWith(x))) continue
      try {
        const st = await stat(full)
        out.push({ name: e.name, path: full, rel: relative(root, full), size: st.size, mtime: st.mtime.toISOString() })
      } catch { /* 跳过 */ }
    }
  }
  await walk(root, 0)
  out.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)))
  if (typeof limit === 'number' && Number.isFinite(limit)) return out.slice(0, Math.max(0, limit))
  return out
}

async function readSettings() {
  const cfg = await loadConfig()
  return {
    downloadDir: cfg.downloadDir,
    cookiesFile: cfg.cookiesFile,
    cookiesFromBrowser: cfg.cookiesFromBrowser,
    proxy: cfg.proxy,
    ffmpegPath: cfg.ffmpegPath,
    ytdlpPath: cfg.ytdlpPath || '',
    browserPath: cfg.browserPath || '',
    browserTimeoutMs: cfg.browserTimeoutMs || 25000,
    maxFrames: cfg.maxFrames,
    minFrames: cfg.minFrames,
    sheetCanvas: cfg.sheetCanvas,
    sheetCells: cfg.sheetCells,
    jpegQuality: cfg.jpegQuality,
    workTtlHours: cfg.workTtlHours,
  }
}

const SETTINGS_KEYS = new Set([
  'downloadDir', 'cookiesFile', 'cookiesFromBrowser', 'proxy', 'ffmpegPath', 'ytdlpPath',
  'browserPath', 'browserTimeoutMs', 'maxFrames', 'minFrames', 'sheetCanvas', 'sheetCells',
  'jpegQuality', 'workTtlHours', 'biliCookie',
])
const BROWSER_NAMES = new Set(['chrome', 'edge', 'firefox', 'brave', 'chromium', 'opera', 'vivaldi', 'safari'])
const NUMERIC_SETTINGS = {
  maxFrames: [1, 500, '最大帧数'],
  minFrames: [1, 120, '最小帧数'],
  sheetCanvas: [256, 4096, '宫格画布边长'],
  sheetCells: [1, 16, '宫格格数'],
  jpegQuality: [1, 10, 'JPEG 质量'],
  workTtlHours: [0, 720, '临时文件保留小时数'],
  browserTimeoutMs: [3000, 180000, '浏览器超时'],
}

async function writeSettings(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('设置格式不正确')
  await mkdir(STATE_DIR, { recursive: true })
  const cur = await loadConfig()
  const clean = {}
  for (const [k, v] of Object.entries(patch)) {
    if (!SETTINGS_KEYS.has(k)) throw new Error(`未知设置项：${k}`)
    clean[k] = v
  }
  const textField = (k, label) => {
    if (!(k in clean)) return
    if (typeof clean[k] !== 'string') throw new Error(`${label}必须是文本`)
    clean[k] = clean[k].trim()
  }
  for (const [k, label] of [['cookiesFile', 'Cookie 文件'], ['ffmpegPath', 'ffmpeg 路径'], ['ytdlpPath', 'yt-dlp 路径'], ['browserPath', '浏览器路径']]) {
    textField(k, label)
    if (k in clean && clean[k] && !existsSync(clean[k])) throw new Error(`${label}不存在：${clean[k]}`)
  }
  textField('biliCookie', 'B 站 Cookie')
  textField('cookiesFromBrowser', '浏览器 Cookie 来源')
  if (clean.cookiesFromBrowser) {
    const browserName = clean.cookiesFromBrowser.split(':')[0].toLowerCase()
    if (!BROWSER_NAMES.has(browserName)) throw new Error('不支持的浏览器')
  }
  if ('downloadDir' in clean) {
    textField('downloadDir', '保存目录')
    if (!clean.downloadDir) throw new Error('保存目录不能为空')
    if (!isAbsolute(clean.downloadDir)) throw new Error('保存目录必须是绝对路径')
    if (existsSync(clean.downloadDir)) {
      try { if (!statSync(clean.downloadDir).isDirectory()) throw new Error('保存目录不是文件夹') } catch (e) {
        if (String(e.message).includes('不是文件夹')) throw e
      }
    }
  }
  if ('proxy' in clean) {
    textField('proxy', '代理')
    if (clean.proxy) {
      let u
      try { u = new URL(normalizeProxy(clean.proxy)) } catch { throw new Error('代理地址格式不正确') }
      if (!/^(https?:|socks[45]h?:)$/i.test(u.protocol)) throw new Error('代理仅支持 http / https / socks')
    }
  }
  for (const [k, [lo, hi, label]] of Object.entries(NUMERIC_SETTINGS)) {
    if (!(k in clean)) continue
    const n = Number(clean[k])
    if (!Number.isFinite(n)) throw new Error(`${label}必须是数字`)
    if (n < lo || n > hi) throw new Error(`${label}需在 ${lo}~${hi} 之间`)
    clean[k] = Math.round(n)
  }
  const next = { ...DEFAULT_CONFIG, ...cur, ...clean }
  if (Number(next.minFrames) > Number(next.maxFrames)) throw new Error('minFrames 不能大于 maxFrames')
  await writeFile(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8')
  configCache = next
  ffmpegDir = null
  ffprobePathCache = null
  ytdlpResolved = null
  proxyCache = null
  proxyCacheAt = 0
  return readSettings()
}

/* ------------------------------------------------------------------ */
/* 工具定义                                                            */
/* ------------------------------------------------------------------ */

const TOOL_DESCRIPTION = `视频与图文（小红书/抖音图集）理解 + 下载。
- action:"probe"：只解析链接元数据与素材列表（视频画质 / 音频 / 图文图片 / 封面 / 头像），不下载。必须最先调用。
  - action:"understand"：视频→抽帧+拼宫格；图文→下载原图+拼带编号宫格。返回图片路径，之后用 read_image 读图来理解内容。
- action:"zoom"：把某张宫格的某一格放大，用于修正小字误读。需要 videoId + sheetIndex + cellIndex。
- action:"download"：开始下载任务（异步，返回 jobId，可在侧栏看进度）。默认选推荐最高画质（分辨率→帧率→编码）；preset:"highest|fhd|hd|sd" 是画质上限（fhd/hd/sd 不会静默升级，无满足项会报错）；可用 variantId（probe 的 qualityJson[].id，譬如抖音 4K 原画 / 60fps HEVC）精确选流；还支持 mode:"video|audio"（仅音频 MP3，仅 B站/yt-dlp）、cover:true、audioId（B站音轨）。用户明确要求保存原片时才用。
- action:"list"：列出本会话已理解的视频。
- action:"cleanup"：清理临时文件。

抖音等 yt-dlp 解析不了的站点：用浏览器拿到视频直链后，通过 streamUrl（和 DASH 双流时的 audioUrl）传入。

推荐顺序：probe → understand → read_image 读图 → 用户决定 → download 或不下载。`

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['probe', 'understand', 'zoom', 'download', 'list', 'cleanup'],
      description: 'probe 解析 | understand 抽帧拼图 | zoom 放大某格 | download 下载 | list 列表 | cleanup 清理',
    },
    url: { type: 'string', description: '视频链接（http 或 https）' },
    streamUrl: { type: 'string', description: '视频直链（yt-dlp 解析不了时用浏览器获取后传入）' },
    audioUrl: { type: 'string', description: '音频直链（DASH 双流，下载合并时用）' },
    referer: { type: 'string', description: '直链访问所需 Referer，默认按站点推断' },
    videoId: { type: 'string', description: 'understand 返回的 videoId' },
    intervalSec: { type: 'number', description: '抽帧间隔（秒）。不填按时长自动计算' },
    canvas: { type: 'number', description: '宫格画布边长，默认 1536' },
    sheetIndex: { type: 'number', description: 'zoom 时第几张宫格（从 1 开始）' },
    cellIndex: { type: 'number', description: 'zoom 时第几格（从 1 开始）' },
    preset: { type: 'string', enum: ['highest', 'fhd', 'hd', 'sd'], description: 'download 画质上限：highest 最高 | fhd 1080P | hd 720P | sd 480P' },
    variantId: { type: 'string', description: 'download 可选：probe 返回的 qualityJson[].id / assets.videos[].id；按精确流下载（含 fps/编码），优先于 preset' },
    mode: { type: 'string', enum: ['video', 'audio'], description: 'download：video 下载视频（默认）| audio 仅下载音频 MP3（仅 B站 / yt-dlp）' },
    cover: { type: 'boolean', description: 'download 时是否同时保存封面' },
    audioId: { type: 'string', description: 'B站音轨 id（probe 的 assets.audios[].id）；不填用最高音质' },
  },
  required: ['action'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    message: { type: 'string' },
    videoId: { type: 'string' },
    title: { type: 'string' },
    duration: { type: 'string' },
    qualities: { type: 'string' },
    qualityJson: { type: 'string' },
    sheetPaths: { type: 'string' },
    timeline: { type: 'string' },
    imagePath: { type: 'string' },
    filePath: { type: 'string' },
    jobId: { type: 'string' },
    infoJson: { type: 'string' },
    source: { type: 'string' },
  },
  required: ['ok', 'message'],
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */


/* ------------------------------------------------------------------ */
/* 多平台采集：原生引擎 + yt-dlp + 浏览器兜底                            */
/* ------------------------------------------------------------------ */

function deriveQualities(videos) {
  return (videos || []).map((v) => ({
    id: String(v.id ?? v.qn ?? v.height ?? ''),
    qn: v.qn ?? v.height ?? 0,
    group: v.group || String(v.height ?? v.qn ?? ''),
    groupLabel: v.groupLabel || v.label || `${v.height || v.qn || ''}P`,
    height: Number(v.height || v.qn || 0),
    width: Number(v.width || 0),
    fps: Number(v.fps || 0),
    codec: v.codec || '',
    label: v.label || `${v.height || v.qn || ''}P`,
    size: Number(v.size || 0),
    merge: v.merge !== undefined ? Boolean(v.merge) : false,
    ext: v.ext || 'mp4',
  }))
}

function nativeHeaders(source) {
  if (source === 'bilibili') return { referer: 'https://www.bilibili.com/', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' }
  if (source === 'douyin') return { referer: 'https://www.douyin.com/', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
  if (source === 'xhs') return { referer: 'https://www.xiaohongshu.com/', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' }
  return { referer: '', ua: '' }
}

/** 统一成工具/面板都能吃的 probe 结果 */
function finishUniversal(info) {
  const assets = info.assets || {}
  // 用引擎原始 videos：它们带 yt-dlp 的 merge/ext 信息；assets.videos 是给面板的展示副本。
  const videos = (Array.isArray(info.videos) && info.videos.length ? info.videos : (assets.videos || []))
  const qualities = deriveQualities(videos)
  return {
    ok: true,
    source: info.source || 'generic',
    id: String(info.id || info.bvid || info.awemeId || info.noteId || ''),
    title: info.title || '',
    uploader: assets.author || info.up?.name || '',
    duration: Number(info.duration) || 0,
    platform: info.source || detectPlatform(info.webpage || ''),
    cover: info.cover || '',
    hasSubtitles: Boolean(info.hasSubtitles),
    hasAudio: Boolean(info.hasAudio),
    webpage: info.webpage || '',
    qualities,
    qualityJson: JSON.stringify(qualities),
    videos,
    audios: assets.audios || info.audios || [],
    covers: assets.covers || info.covers || [],
    images: assets.images || info.images || [],
    avatar: assets.avatar || info.up?.face || '',
    assets,
    info,
  }
}

function infoFromYtdlp(p, url) {
  const videos = (p.qualities || []).map((q) => ({
    id: String(q.id), qn: q.qn ?? q.height, group: q.group || `ytdlp:${q.height || q.id}`,
    groupLabel: q.groupLabel || q.label || `${q.height || ''}P`,
    label: q.label || q.groupLabel || `${q.height || ''}P`,
    height: q.height, width: Number(q.width || 0), fps: q.fps || 0, codec: q.codec || '', size: Number(q.size || 0),
    bandwidth: 0, vip: false,
    url: '', backups: [], merge: q.merge, ext: q.ext,
  }))
  const info = {
    source: 'ytdlp',
    id: p.id || '',
    title: p.title || '',
    duration: p.duration || 0,
    cover: p.cover || '',
    webpage: p.webpage || url,
    hasSubtitles: p.hasSubtitles || false,
    hasAudio: Boolean(p.hasAudio),
    videos,
    audios: [],
    images: [],
    covers: p.cover ? [{ id: 'cover', label: '封面', url: p.cover }] : [],
    up: { name: p.uploader || '', face: '' },
  }
  return decorate(info, 'ytdlp')
}

/** 统一探测入口：原生优先 → yt-dlp → 无头浏览器兜底。 */
async function universalProbe(url, signal = null) {
  if (signal?.aborted) return { ok: false, message: '已取消' }
  const cfg = await loadConfig()
  let prep = { ffmpeg: '' }
  try { prep = await prepareEngines(cfg, cfg.ffmpegPath || '') } catch { /* ignore */ }
  let nativeErr = null
  try {
    let ffprobePath = ''
    try { ffprobePath = await findFfprobe() } catch { /* best effort */ }
    const info = await nativeProbe(url, { ffprobe: ffprobePath })
    if (info) {
      if (signal?.aborted) return { ok: false, message: '已取消' }
      const a = info.assets || {}
      if ((a.videos?.length || 0) + (a.images?.length || 0) > 0) return finishUniversal(info)
      nativeErr = new Error('原生解析没有返回可下载素材')
    }
  } catch (e) {
    nativeErr = e
  }
  let ytErr = null
  try {
    if (signal?.aborted) return { ok: false, message: '已取消' }
    const p = await probeByYtdlp(url, signal)
    if (signal?.aborted) return { ok: false, message: '已取消' }
    if (p.ok && ((p.qualities?.length || 0) > 0 || p.hasAudio)) {
      const info = infoFromYtdlp(p, url)
      return finishUniversal(info)
    }
    ytErr = new Error(p.ok ? 'yt-dlp 没有返回可下载的视频流' : (p.message || 'yt-dlp 解析失败'))
  } catch (e) {
    ytErr = e
  }
  if (signal?.aborted) return { ok: false, message: '已取消' }
  try {
    const info = await browserProbe(url, cfg, signal)
    if (/页面不见了|访问的页面不存在|404 not found/i.test(String(info.title || ''))) throw new Error('页面不存在或链接已失效')
    return finishUniversal(info)
  } catch (e) {
    const parts = [nativeErr?.message, ytErr?.message, e?.message].filter(Boolean)
    return { ok: false, message: `解析失败：${parts.join(' / ') || '未知错误'}` }
  }
}

async function streamFetchToFile(url, file, headers, onProgress, signal) {
  const res = await fetch(url, { headers: headers || {}, signal })
  return streamResponseToFile(res, file, { onProgress, signal })
}

function metaSafe(s, max = 60) {
  return String(s || 'video').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, max) || 'video'
}

/** 按 URL 猜图片扩展名（拿不到就 .jpg）。 */
function urlImageExt(url) {
  try {
    const m = /\.(jpe?g|png|webp|gif)(?:$|[?#])/i.exec(new URL(url).pathname)
    if (m) return '.' + m[1].toLowerCase().replace('jpeg', 'jpg')
  } catch { /* ignore */ }
  return '.jpg'
}

function urlVideoExt(url) {
  try {
    const m = /\.(mp4|webm|mkv|mov|flv)(?:$|[?#])/i.exec(new URL(url).pathname)
    if (m) return '.' + m[1].toLowerCase()
  } catch { /* ignore */ }
  return '.mp4'
}

function jobFail(job, signal, e) {
  for (const it of job.items) {
    if (it.status === 'working' || it.status === 'muxing') {
      it.status = 'error'
      it.error = signal?.aborted ? '已取消' : String(e?.message || e)
    }
  }
  job.status = signal?.aborted ? 'canceled' : 'error'
  job.error = signal?.aborted ? '已取消' : String(e?.message || e)
  job.endedAt = Date.now()
}

/** 浏览器通道的下载：把抓到的直链视频 / 封面 / 图片落盘。 */
async function startBrowserPickJob(url, info, pick, cfgNow) {
  await mkdir(cfgNow.downloadDir, { recursive: true })
  const controller = new AbortController()
  const signal = controller.signal
  const job = bili.createJob(info.title || '视频', cfgNow.downloadDir, controller)
  let folder = ''
  ;(async () => {
    try {
      const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' }
      if (info.headers && info.headers.referer) headers.Referer = info.headers.referer
      folder = join(cfgNow.downloadDir, `${info.source || 'browser'}-${metaSafe(info.id || String(Date.now()), 48)}`)
      await mkdir(folder, { recursive: true })
      const files = []

      if (hasVideoPick(pick)) {
        const v = (info.videos || [])[0]
        if (!v || !v.url) throw new Error('所选视频不存在或没有可用直链，请重新解析后再试')
        if (pick.videoId !== undefined && pick.videoId !== null && pick.videoId !== ''
          && String(pick.videoId) !== String(v.id ?? v.qn ?? v.height ?? '')) {
          throw new Error('所选画质不存在或已过期，请重新解析后再试')
        }
        const item = { kind: 'video', label: '视频', status: 'working', file: null, error: null, parts: [{ name: 'download', received: 0, total: 0 }] }
        job.items.push(item)
        try {
          if (/\.m3u8(?:$|[?#])/i.test(v.url)) throw new Error('该视频是 HLS(m3u8) 切片流，浏览器通道暂不支持，请改用 yt-dlp 支持的链接')
          const file = join(folder, `video${urlVideoExt(v.url)}`)
          await streamFetchToFile(v.url, file, headers, (r, t) => { item.parts[0].received = r; if (t) item.parts[0].total = t }, signal)
          item.file = file; item.status = 'done'; files.push(file)
        } catch (e) {
          if (signal.aborted) throw e
          item.status = 'error'; item.error = e.message
        }
      }

      const wantedCovers = (info.covers || []).filter((c) => (
        Array.isArray(pick.coverIds) && pick.coverIds.length ? pick.coverIds.includes(c.id) : (pick.cover && c.id === 'cover')))
      for (const c of wantedCovers) {
        const item = { kind: 'cover', label: c.label || '封面', status: 'working', file: null, error: null, parts: [] }
        job.items.push(item)
        try {
          const labelSafe = metaSafe(c.label || c.id, 20)
          const labelPart = c.id === 'cover' || labelSafe === '封面' ? '' : `_${labelSafe}`
          const file = join(folder, `cover${labelPart}${urlImageExt(c.url)}`)
          await streamFetchToFile(c.url, file, headers, null, signal)
          item.file = file; item.status = 'done'; files.push(file)
        } catch (e) {
          if (signal.aborted) throw e
          item.status = 'error'; item.error = e.message
        }
      }

      const images = info.images || []
      for (let i = 0; i < images.length; i += 1) {
        const img = images[i]
        if (!(pick.imageIds || []).includes(img.id)) continue
        const item = { kind: 'image', label: img.label || `图 ${i + 1}`, status: 'working', file: null, error: null, parts: [] }
        job.items.push(item)
        try {
          const file = join(folder, `${String(i + 1).padStart(2, '0')}${urlImageExt(img.url)}`)
          await streamFetchToFile(img.url, file, headers, null, signal)
          item.file = file; item.status = 'done'; files.push(file)
        } catch (e) {
          if (signal.aborted) throw e
          item.status = 'error'; item.error = e.message
        }
      }

      try {
        await writeFile(join(folder, 'meta.json'), JSON.stringify({
          title: info.title, author: info.assets?.author || info.up?.name || '', source: info.source, url, pick, files,
        }, null, 2), 'utf8')
      } catch { /* ignore */ }

      bili.settleJob(job)
    } catch (e) {
      jobFail(job, signal, e)
      // 取消/失败后若什么都没下成，顺手把空目录也删掉
      if (folder) {
        try {
          const left = await readdir(folder)
          if (left.length === 0) await rm(folder, { recursive: true, force: true })
        } catch { /* ignore */ }
      }
    }
  })()
  return bili.publicJob(job)
}

/** yt-dlp 通道下载：按 pick 选画质 / 仅音频 / 额外封面。 */
async function startYtdlpPickJob(url, info, pick, cfgNow) {
  const resolved = await resolveYtdlp()
  if (resolved.kind === 'none') throw new Error('找不到 yt-dlp')
  await mkdir(cfgNow.downloadDir, { recursive: true })
  const controller = new AbortController()
  const signal = controller.signal
  const job = bili.createJob(info.title || '视频', cfgNow.downloadDir, controller)
  ;(async () => {
    try {
      let video = null
      const list = info.videos || []
      if (hasVideoPick(pick)) {
        video = findPickedVideo(list, pick)
        if (!video) throw new Error('所选画质不存在或已过期，请重新解析后再试')
      }
      const audioOnly = !video && Boolean(pick.audioMp3 || pick.audio)
      if (video || audioOnly) {
        const item = {
          kind: video ? 'video' : 'audio',
          label: video ? `视频 ${video.label || ''}` : '音频 MP3',
          status: 'working', file: null, error: null,
          parts: [{ name: 'download', received: 0, total: 0 }],
        }
        job.items.push(item)
        const base = await ytdlpBaseArgs()
        const qTag = list.length > 1 ? ' [%(format_id)s]' : ''
        const args = audioOnly
          ? [...base, '--no-playlist', '-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0',
             '-P', cfgNow.downloadDir, '-o', '%(title).120B [%(id)s].%(ext)s', url]
          : [...base, '--no-playlist',
             '-f', (video.merge !== false ? `${video.id}+bestaudio[ext=m4a]/${video.id}+bestaudio/${video.id}+best` : String(video.id)),
             '--merge-output-format', video.ext === 'webm' ? 'mkv' : 'mp4',
             '-P', cfgNow.downloadDir, '-o', `%(title).120B [%(id)s]${qTag}.%(ext)s`, url]
        const inv = ytdlpInvocation(resolved, args)
        const createdPaths = new Set()
        await new Promise((resolveP) => {
          let child = null
          let settled = false
          const finish = () => { if (settled) return; settled = true; signal.removeEventListener('abort', onAbort); resolveP() }
          const onAbort = () => {
            if (!child) return
            // yt-dlp 可能派生 ffmpeg（合并/转 MP3）：Windows 用 taskkill /T 杀整棵进程树
            if (process.platform === 'win32' && child.pid) {
              try {
                const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
                killer.on('error', () => { try { child.kill() } catch { /* ignore */ } })
                return
              } catch { /* fall through */ }
            }
            try { child.kill('SIGKILL') } catch { /* ignore */ }
          }
          try { child = spawn(inv.cmd, inv.args, { windowsHide: true, env: inv.env }) }
          catch (e) { item.status = 'error'; item.error = e.message; finish(); return }
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
          let buf = ''
          const onData = (chunk) => {
            buf += chunk.toString()
            const lines = buf.split(/\r?\n/)
            buf = lines.pop() || ''
            for (const line of lines) {
              const pr = parseProgressLine(line)
              if (pr) { item.parts[0].received = pr.percent; item.parts[0].total = 100 }
              const already = /^\[download\]\s+(.+?)\s+has already been downloaded/.exec(line.trim())
              if (already) { item.file = already[1].trim(); item.parts[0].received = 100; item.parts[0].total = 100 }
              const m = /Destination:\s*(.+)$/.exec(line)
              if (m) { item.file = m[1].trim(); createdPaths.add(item.file) }
              const merged = /Merging formats into "(.+)"$/.exec(line)
              if (merged) { item.file = merged[1].trim(); createdPaths.add(item.file) }
              if (/^ERROR:/.test(line.trim())) item.error = line.trim()
            }
          }
          child.stdout?.on('data', onData)
          child.stderr?.on('data', onData)
          child.on('error', (e) => { if (!item.error) item.error = e.message; item.status = 'error'; finish() })
          child.on('close', (code) => {
            if (signal.aborted) { item.status = 'error'; item.error = '已取消' }
            else if (code === 0) { item.status = 'done'; item.parts[0].received = 100; item.parts[0].total = 100 }
            else { item.status = 'error'; if (!item.error) item.error = 'yt-dlp 退出码 ' + code }
            finish()
          })
        })
        if (signal.aborted) {
          // 被取消时 yt-dlp 可能留下 .part / 分片，清掉本次新建的半截文件
          for (const p of createdPaths) {
            try { await rm(p, { force: true }); await rm(p + '.part', { force: true }) } catch { /* ignore */ }
          }
          item.file = null
          throw new Error('已取消')
        }
      }
      if (pick.cover && info.cover) {
        const item = { kind: 'cover', label: '封面', status: 'working', file: null, error: null, parts: [] }
        job.items.push(item)
        try {
          const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' }
          let ref = defaultReferer(url)
          if (!ref) { try { ref = new URL(url).origin + '/' } catch { /* ignore */ } }
          if (ref) headers.Referer = ref
          const file = join(cfgNow.downloadDir, metaSafe(info.title) + '_cover' + urlImageExt(info.cover))
          await streamFetchToFile(info.cover, file, headers, null, signal)
          item.file = file; item.status = 'done'
        } catch (e) {
          if (signal.aborted) throw e
          item.status = 'error'; item.error = e.message
        }
      }
      bili.settleJob(job)
    } catch (e) {
      jobFail(job, signal, e)
    }
  })()
  return bili.publicJob(job)
}

/** 按来源分发下载。pick 由面板或工具传入。 */
async function startPickDownload(url, info, pick, cfgNow) {
  const src = info && info.source
  await mkdir(cfgNow.downloadDir, { recursive: true })
  const p = { ...(pick || {}) }
  if (p.audioMp3 && !hasVideoPick(p)) p.audio = true
  if (src === 'bilibili' || src === 'douyin' || src === 'xhs') {
    const prep = await prepareEngines(cfgNow, cfgNow.ffmpegPath || '')
    return startNativeDownload(url, info, p, { outDir: cfgNow.downloadDir, ffmpeg: prep.ffmpeg || '' })
  }
  if (src === 'browser') {
    return startBrowserPickJob(url, info, p, cfgNow)
  }
  return startYtdlpPickJob(url, info, p, cfgNow)
}

async function readJsonBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  if (!chunks.length) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return {} }
}

function proxyAlive(url) {
  if (!url) return Promise.resolve(false)
  return new Promise((resolve) => {
    try {
      const u = new URL(url)
      const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
      const sock = net.connect({ host: u.hostname, port })
      let done = false
      const finish = (v) => { if (done) return; done = true; try { sock.destroy() } catch { /* ignore */ } resolve(v) }
      sock.setTimeout(900, () => finish(false))
      sock.once('connect', () => finish(true))
      sock.once('error', () => finish(false))
    } catch { resolve(false) }
  })
}

/* ------------------------------------------------------------------ */
/* 路径边界 / 状态清理                                                  */
/* ------------------------------------------------------------------ */

function isWithin(root, p) {
  if (!p) return false
  const base = resolve(root)
  const abs = resolve(String(p))
  return abs === base || abs.startsWith(base + sep)
}

function ttlCutoff(cfg) {
  const hours = Number(cfg?.workTtlHours)
  return Number.isFinite(hours) && hours > 0 ? Date.now() - hours * 3600_000 : Infinity
}

function stateEntryTime(v) {
  const t = Date.parse(v?.lastAccess || v?.createdAt || '')
  return Number.isFinite(t) ? t : 0
}

/** 从某个 state 对象里删掉超过 TTL 的记录，并删除其工作目录（只允许 WORK_DIR 内）。 */
async function pruneStateEntries(state, cutoff, keepId = '') {
  if (!Number.isFinite(cutoff)) return 0 // workTtlHours=0：关闭自动清理
  let removed = 0
  for (const [id, v] of Object.entries(state.videos || {})) {
    if (keepId && id === keepId) continue
    if (stateEntryTime(v) >= cutoff) continue
    if (isWithin(WORK_DIR, v?.workDir)) {
      try {
        const st = await stat(v.workDir)
        // 目录最近还在写入 → 视为正在使用/刚被复用，先不删（避免删掉进行中的 understand）
        if (st.mtimeMs >= cutoff) continue
      } catch { /* 目录不存在：继续删 state 记录 */ }
      try { await rm(v.workDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    delete state.videos[id]
    removed += 1
  }
  return removed
}

/** 按 workTtlHours 清理所有会话的过期理解记录/工作目录，以及没有 state 引用的孤儿工作目录。 */
async function pruneExpired() {
  const cfg = await loadConfig()
  const cutoff = ttlCutoff(cfg)
  if (!Number.isFinite(cutoff)) return { entries: 0, orphans: 0 }
  let files = []
  try { files = (await readdir(STATE_DIR)).filter((f) => /^state-.*\.json$/.test(f)) } catch { /* no state */ }
  const active = new Set()
  let entries = 0
  for (const f of files) {
    const full = join(STATE_DIR, f)
    let state
    try { state = JSON.parse((await readFile(full, 'utf8')).replace(/^\uFEFF/, '')) } catch { continue }
    if (!state || typeof state !== 'object' || !state.videos || typeof state.videos !== 'object') continue
    const before = Object.keys(state.videos).length
    entries += await pruneStateEntries(state, cutoff)
    const after = Object.keys(state.videos).length
    for (const v of Object.values(state.videos)) {
      if (v?.workDir) active.add(resolve(String(v.workDir)))
    }
    if (after === 0) {
      // 空 state 文件（含历史遗留的 state-default.json）一并清掉
      if (after !== before || before === 0) { try { await rm(full, { force: true }) } catch { /* ignore */ } }
    } else if (after !== before) {
      try { await writeJsonAtomic(full, state) } catch { /* ignore */ }
    }
  }
  let orphans = 0
  let dirs = []
  try { dirs = await readdir(WORK_DIR, { withFileTypes: true }) } catch { /* none */ }
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const abs = resolve(join(WORK_DIR, d.name))
    if (active.has(abs)) continue
    try {
      const st = await stat(abs)
      if (st.mtimeMs < cutoff) { await rm(abs, { recursive: true, force: true }); orphans += 1 }
    } catch { /* ignore */ }
  }
  return { entries, orphans }
}

/** 会话身份：DSH 0.3+ 在 ToolRunContext.agent.session.id；旧版/测试台退回 ctx.get('session') / default。 */
function sessionKeyFromExec(exec, ctx) {
  const a = exec?.agent
  const id = a?.session?.id || a?.sessionId || a?.session?.sessionId
    || exec?.session?.id || exec?.sessionId
  if (id) return String(id)
  try {
    const s = ctx?.get?.('session')
    const legacy = s?.id || s?.sessionId || s?.session?.id
    if (legacy) return String(legacy)
  } catch { /* ignore */ }
  return 'default'
}

export function apply(ctx) {
  const toolDef = {
    name: 'video_lens',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => textBlock(String(value?.message ?? '')),
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `视频 · ${({
        probe: '解析', understand: '理解', zoom: '放大', download: '下载', list: '列表', cleanup: '清理',
      })[args?.action] || '操作'}`,
      kind: 'other',
    }),
    execute: async (args, exec) => {
      const action = String(args?.action || 'probe')
      const sessionKey = sessionKeyFromExec(exec, ctx)
      const signal = exec?.signal || null
      const cfg = await loadConfig()
      if (Number(args?.canvas) > 0) cfg.sheetCanvas = Math.min(4096, Math.max(256, Math.round(Number(args.canvas))))

      const doProbe = async () => {
        if (signal?.aborted) return { ok: false, message: '已取消' }
        const url = String(args?.url || '').trim()
        const streamUrl = String(args?.streamUrl || '').trim()
        if (streamUrl) return probeByStream(streamUrl, String(args?.referer || ''), '', signal)
        if (!/^https?:\/\//i.test(url)) return { ok: false, message: '需要一个 http(s) 链接，或 streamUrl' }
        return universalProbe(url, signal)
      }

      try {
        /* ---------------- probe ---------------- */
        if (action === 'probe') {
          const p = await doProbe()
          if (!p.ok) return { ok: false, message: p.message }
          const qGroups = []
          const qGroupMap = new Map()
          for (const q of p.qualities) {
            const key = q.group || q.label || q.id || ''
            let g = qGroupMap.get(key)
            if (!g) {
              g = { label: q.groupLabel || q.label || key, variants: [] }
              qGroupMap.set(key, g)
              qGroups.push(g)
            }
            g.variants.push(q)
          }
          const qLines = qGroups.slice(0, 12).map((g) => {
            const seen = new Set()
            const opts = []
            for (const v of g.variants) {
              const code = `${v.codec || '?'}${v.fps ? ` ${v.fps}fps` : ''}`
              if (!seen.has(code)) { seen.add(code); opts.push(code) }
            }
            const mergeNote = g.variants.some((v) => v.merge) ? ' · 需合并音轨' : ''
            return `  ${g.label}${opts.length ? ' · ' + opts.join(' / ') : ''}${mergeNote}`
          })
          return {
            ok: true,
            message: [
              `标题：${p.title}`,
              `作者：${p.uploader || '未知'}`, 
              `时长：${fmtTime(p.duration)}（${p.duration} 秒）`,
              `平台：${p.platform}　来源：${p.source}`,
              `字幕：${p.hasSubtitles ? '有' : '无'}`,
              ...(qGroups.length ? [`画质档位（${qGroups.length} 个，按推荐顺序；qualityJson 含每个流的 id，可用 variantId 精确下载）：`, ...qLines] : []),
              ...((p.images || []).length ? [`图文图片：${p.images.length} 张`] : []),
              ...((p.audios || []).length ? [`音轨：${p.audios.length} 条`] : []),
              ...((p.covers || []).length ? [`封面：${p.covers.length} 张`] : []),
              ...(p.hasAudio && !(p.qualities || []).length ? ['这是纯音频源：可用 action:"download" + mode:"audio" 下载 MP3'] : []),
            ].join('\n'),
            title: p.title,
            duration: String(p.duration),
            qualities: p.qualities.map((q) => `${q.label}/${q.fps || 0}fps/${q.codec}`).join(', '),
            qualityJson: JSON.stringify(p.qualities),
            infoJson: JSON.stringify(p.info || {}),
          }
        }

        /* ---------------- understand ---------------- */
        if (action === 'understand') {
          const p = await doProbe()
          if (!p.ok) return { ok: false, message: p.message }
          if (signal?.aborted) return { ok: false, message: '已取消' }

          // 浏览器兜底源没有时长：对直链用 ffprobe 补一次，否则 planFrames(0) 只会抽 1 帧。
          if (p.source === 'browser' && !(Number(p.duration) > 0)) {
            const bv = p.info?.videos?.[0]
            if (bv?.url) {
              const hdrB = p.info?.headers || {}
              const refB = String(hdrB.referer || hdrB.Referer || '') || defaultReferer(String(args?.url || ''))
              const stB = await probeByStream(bv.url, refB, '', signal)
              if (stB.ok && Number(stB.duration) > 0) p.duration = Number(stB.duration)
            }
          }

          const plan = planFrames(p.duration, cfg, Number(args?.intervalSec))
          // B 站多 P：同一个 BV 的不同 P 必须用不同的 videoId/workDir，否则 P2 会复用 P1 的旧帧。
          const pageSuffix = p.source === 'bilibili' && Number(p.info?.pageCount) > 1 ? `-p${Number(p.info?.page) || 1}` : ''
          const vid = `${p.platform}-${p.id || Date.now()}${pageSuffix}`
          const outDir = join(WORK_DIR, vid)
          await mkdir(outDir, { recursive: true })
          // 标记工作目录正在使用：TTL 清理会跳过最近写入的目录，避免删掉刚复用/正在生成的内容
          try { const nowT = new Date(); await utimes(outDir, nowT, nowT) } catch { /* ignore */ }

          const url = String(args?.url || '').trim()
          const streamUrl = String(args?.streamUrl || '').trim()
          const referer = String(args?.referer || '') || defaultReferer(url || streamUrl)
          const imgList = (p.images && p.images.length) ? p.images : []
          const hasVideoTrack = Boolean(p.info && p.info.videos && p.info.videos.length)
          if (imgList.length > 0 && !hasVideoTrack) {
            const hdrI = nativeHeaders(p.source)
            const refI = hdrI.referer || referer
            const uaI = hdrI.ua || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
            const framesI = []
            let failI = 0
            for (let i = 0; i < imgList.length; i += 1) {
              if (signal?.aborted) break
              const im = imgList[i]
              try {
                const fopts = { headers: { 'User-Agent': uaI, Referer: refI } }
                if (signal) fopts.signal = signal
                const res = await fetch(im.url, fopts)
                if (!res.ok) throw new Error('HTTP ' + res.status)
                const buf = Buffer.from(await res.arrayBuffer())
                let ext = '.jpg'
                if (buf.subarray(0, 4).toString() === 'RIFF') ext = '.webp'
                else if (buf[0] === 0x89) ext = '.png'
                const pth = join(outDir, `img${String(i + 1).padStart(2, '0')}${ext}`)
                await writeFile(pth, buf)
                framesI.push({ t: i + 1, path: pth, label: '#' + (i + 1) })
              } catch { failI += 1 }
            }
            if (signal?.aborted) return { ok: false, message: '已取消' }
            if (framesI.length === 0) return { ok: false, message: '图文图片全部下载失败（链接可能已过期或需要登录）' }
            const sheetsI = await buildSheets(framesI, outDir, cfg)
            if (sheetsI.length === 0) return { ok: false, message: `已下载 ${framesI.length} 张图片，但宫格拼图失败` }
            const keyI = sessionKey
            const stateI = await loadState(keyI)
            await pruneStateEntries(stateI, ttlCutoff(await loadConfig()), vid)
            stateI.videos[vid] = {
              id: vid, kind: 'images', url: url || '', title: p.title, platform: p.platform, duration: 0,
              workDir: outDir,
              sheets: sheetsI.map((s) => ({ index: s.index, path: s.path, times: s.times })),
              frames: framesI.map((f) => ({ t: f.t, path: f.path })),
              images: framesI.map((f) => ({ t: f.t, path: f.path, label: f.label })),
              createdAt: new Date().toISOString(), lastAccess: new Date().toISOString(),
            }
            await saveState(keyI, stateI)
            const timelineI = sheetsI.map((s) => `宫格${s.index}：${s.times.map((t) => '#' + t).join(' / ')}`).join('\n')
            const descI = String((p.info && (p.info.desc || p.info.description)) || '').slice(0, 2000)
            return {
              ok: true,
              message: [
                `已下载图文图片 ${framesI.length} 张${failI ? `（失败 ${failI} 张）` : ''}`,
                `生成宫格 ${sheetsI.length} 张：`,
                ...sheetsI.map((s) => `  ${s.path}`),
                '',
                '原始图片：',
                ...framesI.slice(0, 20).map((f) => `  ${f.path}`),
                framesI.length > 20 ? `  …（共 ${framesI.length} 张，目录 ${outDir}）` : '',
                '',
                '宫格对应：',
                timelineI,
                descI ? `\n原文描述：\n${descI}` : '',
                '',
                '用 read_image 读宫格或原图来理解这条图文内容（注意：这是图文作品，不是视频）。',
                `videoId：${vid}`,
              ].filter(Boolean).join('\n'),
              videoId: vid,
              title: p.title,
              duration: '0',
              sheetPaths: sheetsI.map((s) => s.path).join('\n'),
              timeline: timelineI,
            }
          }


          let grabbed
          const nativeV = (p.info && p.info.videos && p.info.videos[0] && p.info.videos[0].url) ? p.info.videos[0] : null
          if (streamUrl) {
            grabbed = await grabFromDirect(streamUrl, plan.times, outDir, cfg, referer, '', signal)
            // 直链定位太慢或失败率高 → 改用本地代理片
            if (!grabbed.ok || grabbed.times.length < plan.times.length * 0.6) {
              const alt = await grabByProxy(url, plan.times, outDir, cfg, p.duration, signal)
              if (alt.ok && alt.times.length > grabbed.times.length) grabbed = alt
            }
          } else if (nativeV) {
            // 原生引擎直链（B站 / 抖音 / 小红书），带对应平台的 Referer/UA
            const hdr = nativeHeaders(p.source)
            const extra = hdr.ua ? `User-Agent: ${hdr.ua}` : ''
            const hdrRef = hdr.referer || referer
            grabbed = await grabFromDirect(nativeV.url, plan.times, outDir, cfg, hdrRef, extra, signal)
            if (!grabbed.ok || grabbed.times.length < plan.times.length * 0.6) {
              const backup = (nativeV.backups || []).find((u) => u && u !== nativeV.url)
              if (backup) {
                const alt2 = await grabFromDirect(backup, plan.times, outDir, cfg, hdrRef, extra, signal)
                if (alt2.ok && alt2.times.length > grabbed.times.length) grabbed = alt2
              }
            }
          } else {
            // 先探一下直链，能拿就用 seek（快）；否则直接走代理片
            const resolved = await resolveYtdlp()
            let direct = ''
            if (resolved.kind !== 'none') {
              const base = await ytdlpBaseArgs()
              const { cmd, args, env } = ytdlpInvocation(resolved, [
                ...base, '-g', '-f', 'bv*[height<=1080]/b', '--no-playlist', url,
              ])
              const g = await run(cmd, args, 120000, env, signal)
              if (g.code === 0) {
                direct = g.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || ''
              }
            }
            if (direct) {
              grabbed = await grabFromDirect(direct, plan.times, outDir, cfg, referer, '', signal)
              if (!grabbed.ok || grabbed.times.length < plan.times.length * 0.6) {
                const alt = await grabByProxy(url, plan.times, outDir, cfg, p.duration, signal)
                if (alt.ok && alt.times.length > grabbed.times.length) grabbed = alt
              }
            } else {
              grabbed = await grabByProxy(url, plan.times, outDir, cfg, p.duration, signal)
              if (!grabbed.ok && !signal?.aborted) grabbed = await grabBySegments(url, plan.times, outDir, cfg, signal)
            }
          }
          if (signal?.aborted) return { ok: false, message: '已取消' }

          // 缺帧补齐：直链定位偶发失败时，用低清代理片把那几帧补回来（保证完整性）
          if (grabbed.ok && grabbed.times.length < plan.times.length) {
            const missing = plan.times.filter((t) => !grabbed.times.includes(t))
            if (missing.length > 0) {
              const fill = await grabByProxy(url, missing, outDir, cfg, p.duration, signal)
              if (fill.ok) {
                grabbed = {
                  ...grabbed,
                  times: [...grabbed.times, ...fill.times].sort((a, b) => a - b),
                  failed: missing.filter((t) => !fill.times.includes(t)),
                  mode: `${grabbed.mode}+补${fill.times.length}`,
                }
              }
            }
          }
          if (signal?.aborted) return { ok: false, message: '已取消' }

          if (!grabbed.ok) {
            return {
              ok: false,
              message: `抽帧失败：${grabbed.reason || '未知'}\n排查：cookiesFile 是否有效、ffmpeg 是否可用、直链是否已过期。`,
            }
          }

          const frames = grabbed.times.map((t) => ({
            t,
            path: join(outDir, `f${String(t).padStart(5, '0')}.jpg`),
          })).filter((f) => existsSync(f.path))

          const sheets = await buildSheets(frames, outDir, cfg)
          if (sheets.length === 0) {
            return { ok: false, message: `已抽到 ${frames.length} 帧，但宫格拼图失败（检查 ffmpeg xstack 支持）。` }
          }

          const key = sessionKey
          const state = await loadState(key)
          await pruneStateEntries(state, ttlCutoff(await loadConfig()), vid)
          state.videos[vid] = {
            id: vid,
            url: url || '',
            title: p.title,
            platform: p.platform,
            duration: p.duration,
            workDir: outDir,
            sheets: sheets.map((s) => ({ index: s.index, path: s.path, times: s.times })),
            frames: frames.map((f) => ({ t: f.t, path: f.path })),
            interval: plan.interval,
            createdAt: new Date().toISOString(),
            lastAccess: new Date().toISOString(),
          }
          await saveState(key, state)

          const timeline = sheets.map(
            (s) => `宫格${s.index}：${s.times.map((t) => fmtTime(t)).join(' / ')}`,
          ).join('\n')

          return {
            ok: true,
            message: [
              `已抽帧 ${frames.length} 张（间隔 ${plan.interval}s，方式 ${grabbed.mode}${grabbed.failed?.length ? `，缺 ${grabbed.failed.length} 帧` : ''}）`,
              `生成宫格 ${sheets.length} 张：`,
              ...sheets.map((s) => `  ${s.path}`),
              '',
              '时间轴：',
              timeline,
              '',
              '用 read_image 读这些宫格来理解内容。',
              `videoId：${vid}`,
            ].join('\n'),
            videoId: vid,
            title: p.title,
            duration: String(p.duration),
            sheetPaths: sheets.map((s) => s.path).join('\n'),
            timeline,
          }
        }

        /* ---------------- zoom ---------------- */
        if (action === 'zoom') {
          const vid = String(args?.videoId || '').trim()
          const state = await loadState(sessionKey)
          const rec = state.videos[vid]
          if (!rec) return { ok: false, message: `没找到 videoId=${vid}。先跑 understand，或用 action:"list" 查看。` }
          if (!isWithin(WORK_DIR, rec.workDir)) return { ok: false, message: '记录的工作目录不在允许范围，请重新 understand。' }
          const sheetIdx = Number(args?.sheetIndex) || 1
          const cellIdx = Number(args?.cellIndex) || 1
          const sheet = rec.sheets.find((s) => s.index === sheetIdx)
          if (!sheet) return { ok: false, message: `没有第 ${sheetIdx} 张宫格（共 ${rec.sheets.length} 张）` }
          if (cellIdx < 1 || cellIdx > sheet.times.length) {
            return { ok: false, message: `第 ${sheetIdx} 张只有 ${sheet.times.length} 格` }
          }
          const t = sheet.times[cellIdx - 1]
          const frame = rec.frames.find((f) => f.t === t)
          if (!frame || !isWithin(rec.workDir, frame.path) || !existsSync(frame.path)) {
            return { ok: false, message: `时间 ${fmtTime(t)} 的原始帧不在了，请重新 understand。` }
          }
          const ff = await findFfmpeg()
          if (!ff) return { ok: false, message: '找不到 ffmpeg' }
          const out = join(rec.workDir, `zoom_s${sheetIdx}_c${cellIdx}.png`)
          const r = await run(ff, [
            '-y', '-hide_banner', '-loglevel', 'error',
            '-i', frame.path, '-vf', 'scale=iw*3:ih*3:flags=lanczos', out,
          ], 60000, null, signal)
          if (r.code !== 0 || !existsSync(out)) return { ok: false, message: `放大失败：${cleanError(r.stderr)}` }
          rec.lastAccess = new Date().toISOString()
          await saveState(sessionKey, state)
          return {
            ok: true,
            message: `已放大 宫格${sheetIdx} 第${cellIdx}格${rec.kind === 'images' ? '（第 ' + t + ' 张图' : '（时间 ' + fmtTime(t) + '）'}，3×）：\n${out}\n用 read_image 读取。`,
            imagePath: out,
          }
        }

        /* ---------------- download ---------------- */
        if (action === 'download') {
          const url = String(args?.url || '').trim()
          const streamUrl = String(args?.streamUrl || '').trim()
          const audioUrl = String(args?.audioUrl || '').trim()
          const cfgNow = await loadConfig()
          await mkdir(cfgNow.downloadDir, { recursive: true })
          const p = await doProbe()
          if (!p.ok) return { ok: false, message: p.message }
          if (signal?.aborted) return { ok: false, message: '已取消' }
          if (streamUrl) {
            const ff = await findFfmpeg()
            if (!ff) return { ok: false, message: '找不到 ffmpeg，无法合并直链' }
            const referer = String(args?.referer || '') || defaultReferer(url || streamUrl)
            let host = ''
            try { host = new URL(streamUrl).hostname } catch { /* ignore */ }
            const cookie = await cookieHeaderFor(cfgNow, host)
            const hdrs = buildHeaders(referer, '', cfgNow)
            const headerBlock = cookie ? `${hdrs}Cookie: ${cookie}\r\n` : hdrs
            const safeTitle = String(p.title || 'video').replace(/[\\/:*?"<>|]/g, '_').slice(0, 100)
            const outFile = join(cfgNow.downloadDir, `${safeTitle}.mp4`)
            const a2 = ['-y', '-hide_banner', '-loglevel', 'error', '-headers', headerBlock, '-i', streamUrl]
            if (audioUrl) a2.push('-headers', headerBlock, '-i', audioUrl, '-map', '0:v:0', '-map', '1:a:0')
            a2.push('-c', 'copy', '-movflags', '+faststart', outFile)
            const r = await run(ff, a2, 1800000, null, signal)
            if (signal?.aborted) return { ok: false, message: '已取消' }
            if (r.code !== 0 || !existsSync(outFile)) return { ok: false, message: `直链下载失败：${cleanError(r.stderr)}` }
            return { ok: true, message: `已下载（直链合并，未重编码）：\n${outFile}`, filePath: outFile }
          }
          if (!/^https?:\/\//i.test(url)) return { ok: false, message: '需要一个 http(s) 链接，或 streamUrl' }
          if (args?.mode && args.mode !== 'video' && args.mode !== 'audio') {
            return { ok: false, message: 'mode 只支持 video 或 audio' }
          }
          if (args?.mode === 'audio' && !['bilibili', 'ytdlp'].includes(p.source)) {
            return { ok: false, message: '这个平台不支持仅下载音频（仅 B站 / yt-dlp 支持）' }
          }
          const pick = {}
          if (args?.mode === 'audio') {
            pick.audio = true
            pick.audioMp3 = true
          } else {
            const preset = String(args?.preset || 'highest')
            const variantId = args?.variantId ? String(args.variantId) : ''
            const q = chooseVariantByPreset(p.qualities || [], preset, variantId)
            if (!q && variantId) {
              return { ok: false, message: `找不到 variantId=${variantId} 的画质；请先 probe 并用 qualityJson[].id 里的 id。` }
            }
            if (!q && (p.qualities || []).length) {
              return { ok: false, message: `没有符合 preset=${preset} 上限的画质；改用 preset:"highest" 或指定 variantId。` }
            }
            if (q) { pick.videoId = q.id; pick.videoQn = q.qn ?? q.height }
          }
          if (!hasVideoPick(pick) && !pick.audioMp3) {
            const imgs = (p.images || [])
            if (imgs.length) pick.imageIds = imgs.map((i) => i.id)
          }
          if (args?.audioId) pick.audioId = String(args.audioId)
          if (args?.cover) pick.cover = true
          const hasPick = hasVideoPick(pick) || Boolean(pick.audio || pick.audioMp3)
            || (pick.imageIds && pick.imageIds.length > 0) || Boolean(pick.cover)
          if (!hasPick) return { ok: false, message: '这条链接没有可下载的素材' }
          const job = await startPickDownload(url, p.info || p, pick, cfgNow)
          return { ok: true, message: `已开始下载：${p.title}\n任务 ${job.id}，可在侧栏查看进度。`, jobId: job.id }
        }
        /* ---------------- list ---------------- */
        if (action === 'list') {
          const state = await loadState(sessionKey)
          const items = Object.values(state.videos)
          if (items.length === 0) return { ok: true, message: '本会话还没有理解过视频。' }
          return {
            ok: true,
            message: `本会话已理解 ${items.length} 个：\n` + items.map(
              (v) => `- ${v.title || v.id}\n  id=${v.id}  时长=${fmtTime(v.duration)}  宫格=${v.sheets.length}  ${String(v.createdAt).slice(0, 16)}`,
            ).join('\n'),
          }
        }

        /* ---------------- cleanup ---------------- */
        if (action === 'cleanup') {
          const key = sessionKey
          const state = await loadState(key)
          const keepId = String(args?.videoId || '')
          let n = 0
          for (const v of Object.values(state.videos)) {
            if (keepId && v.id === keepId) continue
            try {
              if (isWithin(WORK_DIR, v.workDir)) await rm(v.workDir, { recursive: true, force: true })
              delete state.videos[v.id]
              n += 1
            } catch { /* ignore */ }
          }
          await saveState(key, state)
          const pruned = keepId ? null : await pruneExpired().catch(() => null)
          const extra = pruned && (pruned.entries + pruned.orphans) > 0
            ? ` 另外清理过期记录 ${pruned.entries} 条、孤儿工作目录 ${pruned.orphans} 个。` : ''
          return { ok: true, message: `清理了 ${n} 个视频的临时文件${keepId ? `（保留 ${keepId}）` : ''}。${extra}` }
        }

        return { ok: false, message: `未知 action：${action}` }
      } catch (e) {
        return { ok: false, message: `执行出错：${String(e?.message ?? e)}` }
      }    },
  }

  // 注册为 agent 工具
  ctx.effect(() => ctx.tools.register(toolDef))
  // 启动后按 workTtlHours 清理一次过期的理解记录与工作目录（不阻塞注册）。
  // 测试台可设 VLENS_NO_AUTOPRUNE=1，避免带着真实 DSH_HOME 的冒烟脚本误触发清理。
  if (!process.env.VLENS_NO_AUTOPRUNE) {
    ctx.effect(() => {
      const timer = setTimeout(() => { pruneExpired().catch(() => {}) }, 1500)
      timer.unref?.()
      return () => clearTimeout(timer)
    })
  }

  // 同源 HTTP 接口：供侧栏面板使用，与工具共用同一套逻辑
  const webServer = ctx.get?.('webServer')
  if (webServer && typeof webServer.register === 'function') {
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: async (req, res) => {
        try {
          const u = new URL(req.url || '/', 'http://127.0.0.1')
          const route = u.pathname.slice(API_PREFIX.length) || '/'

          const send = (status, body) => {
            res.statusCode = status
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.setHeader('Cache-Control', 'no-store')
            res.end(JSON.stringify(body))
          }

          if (route === '/image') {
            const remote = u.searchParams.get('url') || ''
            if (remote) {
              try {
                const img = await fetchRemoteImage(remote)
                let ct = String(img.type || '').toLowerCase()
                if (ct.startsWith('image/svg')) throw new Error('not a raster image')
                if (!ct.startsWith('image/')) {
                  // 有些 CDN 给 application/octet-stream；按文件头嗅探，仍拒绝 HTML 等非图片内容
                  const b = img.body || Buffer.alloc(0)
                  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) ct = 'image/jpeg'
                  else if (b.length > 8 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) ct = 'image/png'
                  else if (b.length > 12 && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') ct = 'image/webp'
                  else if (b.length > 3 && b.subarray(0, 3).toString() === 'GIF') ct = 'image/gif'
                  else throw new Error('not an image')
                }
                res.statusCode = 200
                res.setHeader('Content-Type', ct)
                res.setHeader('X-Content-Type-Options', 'nosniff')
                res.setHeader('Cache-Control', 'max-age=3600')
                res.end(img.body)
              } catch {
                res.statusCode = 404
                res.end('not found')
              }
              return
            }
            const raw = u.searchParams.get('p') || ''
            const abs = resolve(raw)
            if (!isWithin(WORK_DIR, abs)) { res.statusCode = 404; res.end('not found'); return }
            const stI = await stat(abs).catch(() => null)
            if (!stI?.isFile()) { res.statusCode = 404; res.end('not found'); return }
            const buf = await readFile(abs)
            const lowI = abs.toLowerCase()
            const mime = lowI.endsWith('.png') ? 'image/png'
              : lowI.endsWith('.webp') ? 'image/webp'
                : lowI.endsWith('.gif') ? 'image/gif' : 'image/jpeg'
            res.statusCode = 200
            res.setHeader('Content-Type', mime)
            res.setHeader('X-Content-Type-Options', 'nosniff')
            res.setHeader('Cache-Control', 'no-store')
            res.end(buf)
            return
          }

          if (route === '/state') {
            const cfg = await loadConfig()
            const rs = await resolveYtdlp()
            const ff = await findFfmpeg()
            let version = ''
            if (rs.kind !== 'none') {
              const inv = ytdlpInvocation(rs, ['--version'])
              const r = await run(inv.cmd, inv.args, 20000, inv.env)
              version = (r.stdout || '').trim()
            }
            let proxy = { url: cfg.proxy || '', source: cfg.proxy ? 'manual' : 'none', alive: false }
            if (!proxy.url) {
              try {
                const sys = await readSystemProxy()
                if (sys.enabled && sys.server) proxy = { url: normalizeProxy(sys.server), source: 'system', alive: false }
              } catch { /* ignore */ }
            }
            if (proxy.url) proxy.alive = await proxyAlive(proxy.url)
            let login = { login: false, uname: '' }
            try {
              await prepareEngines(cfg, cfg.ffmpegPath || '').catch(() => {})
              const st2 = await bili.loginStatus()
              login = { login: Boolean(st2.login), uname: st2.uname || '', vip: Boolean(st2.vip) }
            } catch { /* ignore */ }
            send(200, {
              ok: true,
              ytdlp: { ready: rs.kind !== 'none' && Boolean(version), version, kind: rs.kind },
              ffmpeg: { ready: ff !== '', path: ff },
              proxy, login,
              cookies: cfg.cookiesFile && existsSync(cfg.cookiesFile) ? 'file' : (cfg.cookiesFromBrowser ? 'browser' : 'none'),
              downloadDir: cfg.downloadDir,
              workDir: WORK_DIR,
            })
            return
          }

          if (route === '/jobs') {
            send(200, { ok: true, jobs: listEngineJobs() })
            return
          }

          if (route === '/history') {
            const limit = Math.min(Math.max(Number(u.searchParams.get('limit')) || 100, 1), 500)
            const items = await listDownloads(limit)
            const cfg2 = await loadConfig()
            send(200, { ok: true, items, downloadDir: cfg2.downloadDir })
            return
          }

          if (route === '/settings') {
            if (req.method === 'POST') {
              let patch = null
              try {
                const chunks2 = []
                for await (const c of req) chunks2.push(c)
                patch = JSON.parse(Buffer.concat(chunks2).toString('utf8') || '{}')
              } catch {
                send(400, { ok: false, message: '设置内容不是合法 JSON' })
                return
              }
              try {
                const next = await writeSettings(patch)
                send(200, { ok: true, settings: next })
              } catch (e) {
                send(400, { ok: false, message: String(e?.message || e) })
              }
              return
            }
            send(200, { ok: true, settings: await readSettings() })
            return
          }

          if (route === '/open') {
            const raw = u.searchParams.get('p') || ''
            if (!raw) { send(400, { ok: false, message: '缺少路径' }); return }
            const abs = resolve(raw)
            const cfgO = await loadConfig()
            const okDir = isWithin(cfgO.downloadDir, abs) || isWithin(WORK_DIR, abs)
            if (!okDir) { send(400, { ok: false, message: '路径不在允许范围' }); return }
            if (!existsSync(abs)) { send(400, { ok: false, message: '路径不存在（可能已被移动或删除）' }); return }
            // Windows 下 explorer 用单参数 `/select,"<abs>"`（windowsVerbatimArguments）传递；
            // 文件名含引号/换行/控制字符会破坏该参数，直接拒绝而不是拼进命令行。
            if (process.platform === 'win32' && /["\r\n\0]/.test(abs)) {
              send(400, { ok: false, message: '路径包含不支持的字符，无法在资源管理器中定位' })
              return
            }
            const cmd = process.platform === 'win32' ? 'explorer.exe' : (process.platform === 'darwin' ? 'open' : 'xdg-open')
            // Windows：explorer 对 `/select,` 后紧跟引号路径的单参数形式才会真正选中文件（两个参数只会打开目录）
            const args = process.platform === 'win32' ? [`/select,"${abs}"`] : [abs]
            try {
              const opts = { detached: true, stdio: 'ignore', windowsHide: false }
              // 必须原样传递参数：Node 默认会给含引号的参数再转义，explorer 会把它当成普通路径（只打开文档/目录）
              if (process.platform === 'win32') opts.windowsVerbatimArguments = true
              const child = spawn(cmd, args, opts)
              child.on('error', () => { /* 资源管理器不可用时忽略 */ })
              child.unref()
            } catch { /* ignore */ }
            send(200, { ok: true })
            return
          }

          if (route === '/folder-picker') {
            if (req.method !== 'POST') { send(405, { ok: false, message: '请使用 POST' }); return }
            const cfgP = await loadConfig()
            const picked = await pickFolder({ current: cfgP.downloadDir || '' })
            send(200, picked)
            return
          }

          if (route === '/probe' && req.method === 'POST') {
            const b = await readJsonBody(req)
            const url = String(b.url || '').trim()
            if (!/^https?:\/\//i.test(url)) { send(400, { ok: false, message: '需要一个 http(s) 链接' }); return }
            const p = await universalProbe(url)
            if (!p.ok) { send(200, { ok: false, message: p.message }); return }
            send(200, { ok: true, info: p.info, title: p.title, duration: p.duration, source: p.source })
            return
          }

          if (route === '/download' && req.method === 'POST') {
            const b = await readJsonBody(req)
            const url = String(b.url || '').trim()
            if (!/^https?:\/\//i.test(url)) { send(400, { ok: false, message: '需要一个 http(s) 链接' }); return }
            let info = b.info && typeof b.info === 'object' ? b.info : null
            let pick = b.pick && typeof b.pick === 'object' ? b.pick : null
            if (!info) {
              const p = await universalProbe(url)
              if (!p.ok) { send(200, { ok: false, message: p.message }); return }
              info = p.info
            }
            const srcD = String(info.source || info.assets?.source || '')
            if (b.mode === 'audio' && !['bilibili', 'ytdlp'].includes(srcD)) {
              send(400, { ok: false, message: '这个平台不支持仅下载音频（仅 B站 / yt-dlp 支持）' })
              return
            }
            if (!pick) {
              pick = {}
              const preset = String(b.preset || 'highest')
              const qs = info.assets?.videos || info.videos || []
              const variantId = b.variantId ? String(b.variantId) : ''
              const q = chooseVariantByPreset(qs, preset, variantId)
              if (b.mode === 'audio') { pick.audio = true; pick.audioMp3 = true }
              else if (!q && qs.length) {
                send(400, { ok: false, message: variantId ? `找不到 variantId=${variantId} 的画质` : `没有符合 preset=${preset} 上限的画质` })
                return
              } else if (q) { pick.videoId = q.id; pick.videoQn = q.qn ?? q.height ?? q.id }
              if (!hasVideoPick(pick) && !pick.audioMp3) {
                const imgs = info.assets?.images || info.images || []
                if (imgs.length) pick.imageIds = imgs.map((i) => i.id)
              }
            }
            if (b.cover) pick.cover = true
            if (b.audioId) pick.audioId = String(b.audioId)
            const cfgD = await loadConfig()
            const job = await startPickDownload(url, info, pick, cfgD)
            send(200, { ok: true, job })
            return
          }

          if (route === '/cancel' && req.method === 'POST') {
            const b = await readJsonBody(req)
            send(200, { ok: cancelEngineJob(String(b.id || '')) })
            return
          }

          if (route === '/login' && req.method === 'POST') {
            const b = await readJsonBody(req)
            const raw = String(b.cookie || '').trim()
            if (!raw) { send(400, { ok: false, message: '请输入 Cookie' }); return }
            const cookie = /sessdata=/i.test(raw) ? raw : 'SESSDATA=' + raw.replace(/^SESSDATA=/i, '')
            bili.setCookie(cookie)
            const login = await bili.loginStatus().catch(() => ({ login: false }))
            if (!login.login) { bili.setCookie(''); send(200, { ok: false, login }); return }
            await writeSettings({ biliCookie: cookie })
            send(200, { ok: true, login })
            return
          }

          if (route === '/logout' && req.method === 'POST') {
            bili.setCookie('')
            const cfgL = await loadConfig()
            // 同时清掉 cookies 文件里的 B 站域 cookie，否则下一次 prepare 会把 SESSDATA 重新装回来
            let stripErr = ''
            for (const f of new Set([String(cfgL.cookiesFile || ''), join(STATE_DIR, 'cookies.txt')])) {
              if (!f || !existsSync(f)) continue
              try {
                const raw = await readFile(f, 'utf8')
                const next = stripCookiesForDomain(raw, (d) => /(^|\.)bilibili\.com$/i.test(d))
                if (next !== raw) await writeFile(f, next, 'utf8')
              } catch (e) { stripErr = String(e?.message || e) }
            }
            await writeSettings({ biliCookie: '' })
            if (stripErr) {
              send(500, { ok: false, message: `已退出内存登录，但清理 Cookie 文件失败（可能被占用/只读）：${stripErr}` })
              return
            }
            send(200, { ok: true })
            return
          }

          if (route === '/login/status') {
            const cfgL = await loadConfig()
            await prepareEngines(cfgL, cfgL.ffmpegPath || '').catch(() => {})
            const login = await bili.loginStatus().catch(() => ({ login: false }))
            send(200, { ok: true, login })
            return
          }

          if (route === '/login/browser' && req.method === 'POST') {
            const b = await readJsonBody(req)
            const br = String(b.browser || '').trim().toLowerCase()
            const allowed = new Set(['chrome', 'edge', 'firefox', 'brave', 'chromium', 'opera', 'vivaldi', 'safari'])
            if (br && !allowed.has(br)) { send(400, { ok: false, message: '不支持的浏览器' }); return }
            await writeSettings(br ? { cookiesFromBrowser: br, cookiesFile: '' } : { cookiesFromBrowser: '' })
            send(200, { ok: true })
            return
          }

          if (route === '/login/cookies' && req.method === 'POST') {
            const b = await readJsonBody(req)
            const text0 = String(b.text || '').trim()
            if (!text0) { send(400, { ok: false, message: '内容为空' }); return }
            let out = text0
            if (parseNetscapeCookies(text0).length === 0) {
              const host = String(b.domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
              if (!host) { send(400, { ok: false, message: '需要域名（如 youtube.com）' }); return }
              const expires = Math.floor(Date.now() / 1000) + 180 * 24 * 3600
              const rows = []
              for (const pair of text0.split(';').map((s) => s.trim()).filter(Boolean)) {
                const at = pair.indexOf('=')
                if (at <= 0) continue
                const name0 = pair.slice(0, at).trim()
                const value = pair.slice(at + 1).trim()
                if (!name0 || /[\t\n]/.test(name0 + value)) continue
                rows.push(['.' + host, 'TRUE', '/', 'TRUE', String(expires), name0, value].join('\t'))
              }
              if (!rows.length) { send(400, { ok: false, message: '没解析出任何 cookie' }); return }
              out = '# Netscape HTTP Cookie File\n' + rows.join('\n') + '\n'
            }
            await mkdir(STATE_DIR, { recursive: true })
            const target = join(STATE_DIR, 'cookies.txt')
            await writeFile(target, out, 'utf8')
            await writeSettings({ cookiesFile: target, cookiesFromBrowser: '', biliCookie: '' })
            // 立即让内存里的 B 站 Cookie 生效，不等下一次 prepare
            const cfgNew = await loadConfig()
            await prepareEngines(cfgNew, cfgNew.ffmpegPath || '').catch(() => {})
            send(200, { ok: true })
            return
          }

          if (route === '/qr/start' && req.method === 'POST') {
            try {
              const { url: qrUrl, key } = await bili.qrGenerate()
              const svg = encodeQrSvg(qrUrl, { scale: 4, margin: 4, dark: '#111', light: '#fff' })
              send(200, { ok: true, key, svg, url: qrUrl })
            } catch (e) {
              send(200, { ok: false, message: String(e?.message || e) })
            }
            return
          }

          if (route === '/qr/poll' && req.method === 'POST') {
            const b = await readJsonBody(req)
            const key = String(b.key || '')
            if (!key) { send(400, { ok: false, message: '缺少 key' }); return }
            const result = await bili.qrPoll(key)
            if (result.state !== 'ok') { send(200, { ok: true, state: result.state, message: result.message || '' }); return }
            bili.setCookie(result.cookie || '')
            const login = await bili.loginStatus().catch(() => ({ login: false }))
            if (!login.login) { bili.setCookie(''); send(200, { ok: true, state: 'unknown', message: '扫码完成但 Cookie 无效，请重试' }); return }
            await writeSettings({ biliCookie: result.cookie || '' })
            send(200, { ok: true, state: 'ok', login })
            return
          }

          let body = {}
          if (req.method === 'POST') {
            const chunks = []
            for await (const c of req) chunks.push(c)
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { body = {} }
          }

          const map = { '/probe': 'probe', '/understand': 'understand', '/download': 'download', '/zoom': 'zoom', '/list': 'list', '/cleanup': 'cleanup' }
          const action = map[route]
          if (!action) { send(404, { ok: false, message: 'unknown route ' + route }); return }
          const result = await toolDef.execute({ ...body, action })
          send(200, result)
        } catch (e) {
          try {
            res.statusCode = 500
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ ok: false, message: String((e && e.message) || e) }))
          } catch { /* 连接已断 */ }
        }
      },
    }))
  }
}

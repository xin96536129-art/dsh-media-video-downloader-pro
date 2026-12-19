/** DSH entry: local acquisition, frame evidence, background transfers and sidebar routes. */
import { evidenceStore, isWithin, contained, atomicWrite } from './storage.mjs'
import { settingsStore, normalizeProxy } from './settings.mjs'
import { fmtTime, planFrames, webUrl, mediaInput, startDirect } from './media.mjs'
import { describeProbe, probeCache, selectDownload, sessionJobs, readJsonBody, safeText, badRequest } from './protocol.mjs'
import { buildSheets } from './sheets.mjs'
import { transferYtdlp } from './engines/ytdlp-transfer.mjs'
import { startJob, cancelJob, listJobs, cancelAllJobs } from './jobs.mjs'
import { fetchArtwork, saveArtwork, safeName } from './engines/native-transfer.mjs'
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import {
  mkdir, readFile, readdir, stat, writeFile, rm, mkdtemp, rename, rmdir,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import {
  prepare as prepareEngines, decorate, nativeProbe, browserProbe,
  startNativeDownload,
  fetchRemoteImage,
} from './engines/acquire.mjs'
import * as bili from './engines/bili.mjs'
import { encodeQrSvg } from './engines/qr.mjs'
import { parseNetscapeCookies, stripCookiesForDomain } from './engines/cookies.mjs'
import { streamResponseToFile } from './engines/stream.mjs'
import { pickFolder } from './folder-picker.mjs'
import { buildYtdlpVariants, shortEdge, codecName, findPickedVideo, hasVideoPick } from './engines/quality.mjs'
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

const evidence = evidenceStore(STATE_DIR, WORK_DIR)
const { loadConfig, readSettings, writeSettings: persistSettings } = settingsStore(CONFIG_PATH, () => {
  ffmpegDir = null
  ffprobePathCache = null
  ytdlpResolved = null
  proxyCache = null
  proxyCacheAt = 0
})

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
    child.stdout?.setEncoding('utf8').on('data', d => { out += d })
    child.stderr?.setEncoding('utf8').on('data', d => { err = (err + d).slice(-65536) })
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
  return safeText(String(text || '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1))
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
  if (process.platform === 'win32') candidates.push('py')
  candidates.push('python')
  candidates.push('python3')

  for (const c of candidates) {
    if (!['py', 'python', 'python3'].includes(c) && !existsSync(c)) continue
    const r = await run(c, [...(c === 'py' ? ['-3'] : []), '-c', 'import sys; print(sys.executable if sys.version_info >= (3, 11) else "")'], 15000, { ...process.env, PYTHONUTF8: '1' })
    if (r.code === 0 && r.stdout.trim() && existsSync(r.stdout.trim())) {
      pythonPath = r.stdout.trim()
      return pythonPath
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
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONWARNINGS: 'ignore',
  }
  if (resolved.vendor) {
    env.PYTHONPATH = resolved.vendor + (process.env.PYTHONPATH ? delimiter + process.env.PYTHONPATH : '')
  }
  return env
}

function ytdlpInvocation(resolved, extraArgs) {
  const args = resolved.kind === 'module'
    ? ['-B', '-m', 'yt_dlp', '--ignore-config', ...extraArgs]
    : ['--ignore-config', ...extraArgs]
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
      message: '找不到可用的 yt-dlp：请确认插件 vendor 完整且系统有 Python 3.11+，或在配置里指定 ytdlpPath。',
    }
  }
  const base = await ytdlpBaseArgs()
  const { cmd, args, env } = ytdlpInvocation(resolved, [
    ...base, '--dump-single-json', '--no-playlist', '--', url,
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
      let height = shortEdge(info)
      let fps = Number(info.fps) || 0
      // yt-dlp 对直链文件通常不给 duration/height：用 ffprobe 补，避免 understand 只抽 1 帧
      const st = await probeByStream(String(info.url), '', '', signal).catch(() => null)
      if (st?.ok) {
        height = Number(st.qualities?.[0]?.height) || height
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
        silent: st?.ok ? !st.hasAudio : info.acodec === 'none',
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
  const args = ['-v', 'error', '-show_entries', 'format=duration:stream=width,height,codec_name,codec_type,avg_frame_rate', '-of', 'json',
    ...await mediaInput(streamUrl, referer, cfg, extraHeaders), streamUrl]
  const r = await run(ffprobe, args, 60000, null, signal)
  if (r.code !== 0) return { ok: false, message: `ffprobe 探测失败：${cleanError(r.stderr)}` }
  let j
  try { j = JSON.parse(r.stdout) } catch { return { ok: false, message: 'ffprobe 返回非法 JSON' } }
  const vs = (j.streams || []).find((s) => Number(s.width) > 0) || {}
  if (!vs.width) return { ok: false, message: '该直链没有可用的视频轨' }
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
    hasAudio: j.streams.some(s => s.codec_type === 'audio'),
    qualities: [{
      id: 'stream',
      width: Number(vs.width) || 0, height: shortEdge(vs),
      fps: parseFrameRate(vs.avg_frame_rate),
      codec: String(vs.codec_name || ''),
      label: shortEdge(vs) ? shortEdge(vs) + 'p' : '未知',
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

async function grabFromDirect(streamUrl, times, outDir, cfg, referer, extraHeaders, signal = null) {
  const ff = await findFfmpeg()
  if (!ff) return { ok: false, times: [], reason: '找不到 ffmpeg' }
  await mkdir(outDir, { recursive: true })
  const input = await mediaInput(streamUrl, referer, cfg, extraHeaders)

  const done = []
  const failed = []
  for (const t of times) {
    if (signal?.aborted) break
    const out = join(outDir, `f${String(t).padStart(5, '0')}.jpg`)
    if (existsSync(out)) { done.push(t); continue }
    const r = await run(ff, [
      '-y', '-hide_banner', '-loglevel', 'error',
      ...input,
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
      '-o', proxyPath, '--', url,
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
      '-o', join(segDir, 'seg.%(ext)s'), '--', url,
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

async function composeSheets(frames, dir, cfg, signal) {
  return buildSheets(frames, dir, cfg, { ff: await findFfmpeg(), ffprobe: await findFfprobe(), run, signal, fmtTime })
}

/** 扫描下载目录：跨会话可见的根源——读磁盘，不读会话状态。 */
async function listDownloads(limit) {
  const cfg = await loadConfig()
  const root = cfg.downloadDir
  if (!existsSync(root)) return []
  const exts = ['.mp4', '.mkv', '.webm', '.m4a', '.mp3', '.flv', '.mov', '.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.opus', '.ogg']
  const out = []
  async function walk(dir, depth) {
    if (depth > 2) return
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (!/^\.(?:vlens-yt|bili)-/.test(e.name)) await walk(full, depth + 1)
        continue
      }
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

const TOOL_DESCRIPTION = `解析、理解或保存视频和图集。probe 列出可选 variantId、audioId；understand 返回本地宫格路径和时间轴，用 read_image 查看，zoom 放大单格。无需为下载先做理解。
只在用户明确要求保存时 download；返回 jobId 表示已启动，不是已保存。用 status 确认文件或部分失败，cancel 请求取消。list、cleanup 仅管理本会话的理解记录，不删除下载成品。`

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['probe', 'understand', 'zoom', 'download', 'status', 'cancel', 'list', 'cleanup'],
      description: 'probe 解析 | understand 抽帧 | zoom 放大 | download 保存 | status 查询 | cancel 取消 | list 列表 | cleanup 清理',
    },
    url: { type: 'string', description: '视频链接（http 或 https）' },
    streamUrl: { type: 'string', description: '视频直链（yt-dlp 解析不了时用浏览器获取后传入）' },
    audioUrl: { type: 'string', description: '音频直链（DASH 双流，下载合并时用）' },
    referer: { type: 'string', description: '直链访问所需 Referer，默认按站点推断' },
    jobId: { type: 'string', description: '本会话 download 返回的任务 ID，status / cancel 必填' },
    videoId: { type: 'string', description: 'zoom 使用的理解记录 ID；cleanup 时传入表示保留这条记录' },
    startSec: { type: 'number', minimum: 0, description: '理解区间起点（秒），默认 0' },
    endSec: { type: 'number', exclusiveMinimum: 0, description: '理解区间终点（秒），默认片尾' },
    maxFrames: { type: 'integer', minimum: 1, maximum: 500, description: '本次抽帧预算，不超过设置中的最大帧数' },
    intervalSec: { type: 'number', minimum: 0.001, description: '抽帧间隔（秒）。不填按时长自动计算' },
    canvas: { type: 'integer', minimum: 256, maximum: 4096, description: '宫格画布边长，默认 1536' },
    sheetIndex: { type: 'integer', minimum: 1, description: 'zoom 时第几张宫格（从 1 开始）' },
    cellIndex: { type: 'integer', minimum: 1, description: 'zoom 时第几格（从 1 开始）' },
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
    jobId: { type: 'string' }, status: { type: 'string' }, partial: { type: 'boolean' },
    infoJson: { type: 'string' },
    source: { type: 'string' },
  },
  required: ['ok', 'message'],
}

/* ------------------------------------------------------------------ */
/* 多平台采集：原生引擎 + yt-dlp + 浏览器兜底                            */
/* ------------------------------------------------------------------ */

function nativeHeaders(source) {
  if (source === 'bilibili') return { referer: 'https://www.bilibili.com/', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' }
  if (source === 'douyin') return { referer: 'https://www.douyin.com/', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
  if (source === 'xhs') return { referer: 'https://www.xiaohongshu.com/', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' }
  return { referer: '', ua: '' }
}

/** 统一成工具/面板都能吃的 probe 结果 */
function finishUniversal(info) {
  const { assets } = info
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
    qualities: assets.videos,
    audios: assets.audios,
    covers: assets.covers,
    images: assets.images,
    avatar: assets.avatar,
    info,
  }
}

function infoFromYtdlp(p, url) {
  const info = {
    source: 'ytdlp',
    id: p.id || '',
    title: p.title || '',
    duration: p.duration || 0,
    cover: p.cover || '',
    webpage: p.webpage || url,
    hasSubtitles: p.hasSubtitles || false,
    hasAudio: Boolean(p.hasAudio),
    videos: p.qualities,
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
  await prepareEngines(cfg, cfg.ffmpegPath || '')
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
    if (!info.assets.videos.length && !info.assets.images.length) throw new Error('浏览器未找到视频或图集')
    return finishUniversal(info)
  } catch (e) {
    const parts = [nativeErr?.message, ytErr?.message, e?.message].filter(Boolean)
    return { ok: false, message: `解析失败：${safeText(parts.join(' / ')) || '未知错误'}` }
  }
}

function urlVideoExt(url) {
  try {
    const m = /\.(mp4|webm|mkv|mov|flv)(?:$|[?#])/i.exec(new URL(url).pathname)
    if (m) return '.' + m[1].toLowerCase()
  } catch { /* ignore */ }
  return '.mp4'
}

/** Browser fallback: each selection owns its folder. Never persist the signed page URL. */
async function startBrowserPickJob(url, info, pick, cfg) {
  const folder = await mkdtemp(join(cfg.downloadDir, 'browser-' + safeName(info.id, 32) + '-'))
  return startJob(info.title || '视频', folder, null, async context => {
    try { await transferBrowser(context, url, info, pick, folder) }
    finally { await rmdir(folder).catch(() => {}) } // 仅删除空目录，不动已保存的条目。
  })
}

async function transferBrowser(context, url, info, pick, folder) {
  const { signal, addItem, track } = context
  const headers = { 'User-Agent': 'Mozilla/5.0', Referer: info.headers?.referer || defaultReferer(url) }
  if (hasVideoPick(pick)) {
    const v = findPickedVideo(info.assets.videos, pick)
    const item = addItem('video', '视频')
    try {
      if (!v?.url) throw new Error('所选视频已失效，请重新解析')
      if (/\.m3u8(?:$|[?#])/i.test(v.url)) throw new Error('浏览器通道暂不支持 HLS，请使用 yt-dlp 或直链')
      const file = join(folder, 'video' + urlVideoExt(v.url))
      const res = await fetch(webUrl(v.url), { headers, signal })
      await streamResponseToFile(res, file, { onProgress: track(item, 'download'), signal })
      item.file = file; item.status = 'done'
    } catch (e) {
      signal.throwIfAborted()
      item.status = 'error'; item.error = e.message
    }
  }
  await saveArtwork(context, info, pick, 'media', (src, sig) => fetchArtwork(src, headers, sig))
  const files = context.job.items.filter(item => item.file).map(item => relative(folder, item.file))
  signal.throwIfAborted()
  if (files.length) await atomicWrite(join(folder, 'meta.json'), JSON.stringify({ title: safeText(info.title), author: safeText(info.up?.name), source: 'browser', files }))
}

async function startYtdlpPickJob(url, info, pick, cfg) {
  return startJob(info.title || '视频', cfg.downloadDir, null, async context => {
    const { signal, addItem, track } = context
    let video = null
    const list = info.videos || []
    if (hasVideoPick(pick)) {
      video = findPickedVideo(list, pick)
      if (!video) throw new Error('所选画质不存在或已过期，请重新解析后再试')
    }
    const audioOnly = !video && Boolean(pick.audioMp3 || pick.audio)
    if (video || audioOnly) {
      const item = addItem(video ? 'video' : 'audio', video
        ? ['视频 ' + video.label, video.fps && `${video.fps}fps`, video.codec].filter(Boolean).join(' · ')
        : '音频 MP3')
      track(item, 'download')
      try {
        const resolved = await resolveYtdlp()
        if (resolved.kind === 'none') throw new Error('找不到 yt-dlp')
        await transferYtdlp({ resolved, invoke: ytdlpInvocation, base: await ytdlpBaseArgs(), url, video, audioOnly,
          multiple: list.length > 1, dir: cfg.downloadDir, signal, item, kill: killChildTree, ffmpeg: await findFfmpeg() })
      } catch (e) {
        signal.throwIfAborted()
        item.status = 'error'; item.error = e.message
      }
    }
    const headers = { 'User-Agent': 'Mozilla/5.0', Referer: defaultReferer(url) || new URL(url).origin + '/' }
    await saveArtwork(context, info, pick, safeName(info.title), (src, sig) => fetchArtwork(src, headers, sig))
  })
}

/** 按来源分发下载。pick 由面板或工具传入。 */
async function startPickDownload(url, info, pick, cfgNow) {
  const src = info && info.source
  const p = { ...(pick || {}) }
  if (p.audioMp3 && !hasVideoPick(p)) p.audio = true
  // Recheck at submission too: the panel may not have received /state yet, or be retrying an old plan.
  const mux = src === 'ytdlp' && hasVideoPick(p) && findPickedVideo(info.videos, p)?.merge
  const mp3 = p.audioMp3 || (src === 'ytdlp' && p.audio && !hasVideoPick(p))
  if ((mp3 || mux) && !await findFfmpeg()) throw new Error(mp3 ? '转 MP3 需要 FFmpeg' : '所选画质需要 FFmpeg 合并音轨')
  await mkdir(cfgNow.downloadDir, { recursive: true })
  if (src === 'bilibili' || src === 'douyin' || src === 'xhs') {
    const prep = await prepareEngines(cfgNow, await findFfmpeg())
    return startNativeDownload(url, info, p, { outDir: cfgNow.downloadDir, ffmpeg: prep.ffmpeg || '' })
  }
  if (src === 'browser') {
    return startBrowserPickJob(url, info, p, cfgNow)
  }
  return startYtdlpPickJob(url, info, p, cfgNow)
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

async function pruneExpired() {
  return evidence.cleanup(null, '', (await loadConfig()).workTtlHours)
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
  const session = sessionJobs()
  const probes = probeCache()
  let revision = 0
  let qrSession = null
  async function writeSettings(patch) {
    const settings = await persistSettings(patch)
    revision++
    qrSession = null
    probes.clear()
    return settings
  }
  async function panelProbe(url) {
    const before = revision
    const result = await universalProbe(url)
    if (revision !== before) throw badRequest('解析期间设置或登录状态已变更，请重新解析')
    return result
  }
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
        probe: '解析', understand: '理解', zoom: '放大', download: '下载', status: '进度', cancel: '取消', list: '列表', cleanup: '清理',
      })[args?.action] || '操作'}`,
      kind: 'other',
    }),
    execute: async (args, exec) => {
      const action = String(args?.action || 'probe')
      const sessionKey = sessionKeyFromExec(exec, ctx)
      const signal = exec?.signal || null
      let lease
      try {
        if (signal?.aborted) return { ok: false, message: '已取消' }
        if (action === 'status' || action === 'cancel') return session.inspect(sessionKey, args.jobId, action === 'cancel')
        const cfg = await loadConfig()
        if (Number(args?.canvas) > 0) cfg.sheetCanvas = Math.min(4096, Math.max(256, Math.round(Number(args.canvas))))
        const doProbe = async () => {
          const url = String(args?.url || '').trim()
          const stream = String(args?.streamUrl || '').trim()
          if (stream) return probeByStream(stream, args.referer || defaultReferer(url || stream), '', signal)
          webUrl(url)
          return universalProbe(url, signal)
        }
        if (action === 'probe') {
          const p = await doProbe()
          signal?.throwIfAborted()
          return p.ok ? describeProbe(p) : { ok: false, message: safeText(p.message) }
        }

        /* ---------------- understand ---------------- */
        if (action === 'understand') {
          const p = await doProbe()
          if (!p.ok) return { ok: false, message: safeText(p.message) }
          p.title = safeText(p.title)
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

          const plan = planFrames(p.duration, cfg, args)
          lease = await evidence.begin()
          const { id: vid, dir: outDir } = lease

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
                const { body: buf } = await fetchArtwork(im.url, { 'User-Agent': uaI, Referer: refI }, signal)
                const ext = bili.imageExtFrom(buf)
                const pth = join(outDir, `img${String(i + 1).padStart(2, '0')}${ext}`)
                await writeFile(pth, buf)
                framesI.push({ t: i + 1, path: pth, label: '#' + (i + 1) })
              } catch { failI += 1 }
            }
            if (signal?.aborted) return { ok: false, message: '已取消' }
            if (framesI.length === 0) return { ok: false, message: '图文图片全部下载失败（链接可能已过期或需要登录）' }
            const sheetsI = await composeSheets(framesI, outDir, cfg, signal)
            signal?.throwIfAborted()
            await evidence.add(sessionKey, {
              id: vid, kind: 'images', title: safeText(p.title), platform: p.platform, duration: 0,
              workDir: outDir,
              sheets: sheetsI.map((s) => ({ index: s.index, path: s.path, times: s.times })),
              frames: framesI.map((f) => ({ t: f.t, path: f.path })),
              createdAt: new Date().toISOString(), lastAccess: new Date().toISOString(),
            })
            const timelineI = sheetsI.map((s) => `宫格${s.index}：${s.times.map((t) => '#' + t).join(' / ')}`).join('\n')
            const descI = safeText(p.info?.desc || p.info?.description, 2000)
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
                ...base, '-g', '-f', 'bv*[height<=1080]/b', '--no-playlist', '--', url,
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
          if (url && !streamUrl && grabbed.ok && grabbed.times.length < plan.times.length) {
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
              message: `抽帧失败：${safeText(grabbed.reason) || '未知'}\n排查：cookiesFile 是否有效、ffmpeg 是否可用、直链是否已过期。`,
            }
          }

          const frames = grabbed.times.map((t) => ({
            t,
            path: join(outDir, `f${String(t).padStart(5, '0')}.jpg`),
          })).filter((f) => existsSync(f.path))

          const sheets = await composeSheets(frames, outDir, cfg, signal)
          if (!sheets.length) throw new Error('未生成宫格')
          signal?.throwIfAborted()
          await evidence.add(sessionKey, {
            id: vid,
            title: p.title,
            platform: p.platform,
            duration: p.duration,
            workDir: outDir,
            sheets: sheets.map((s) => ({ index: s.index, path: s.path, times: s.times })),
            frames: frames.map((f) => ({ t: f.t, path: f.path })),
            interval: plan.interval,
            createdAt: new Date().toISOString(),
            lastAccess: new Date().toISOString(),
          })

          const timeline = sheets.map(
            (s) => `宫格${s.index}：${s.times.map((t) => fmtTime(t)).join(' / ')}`,
          ).join('\n')

          return {
            ok: true,
            message: [
              `已抽帧 ${frames.length} 张（${plan.interval ? `间隔约 ${plan.interval}s，` : ''}方式 ${grabbed.mode || '分段'}${frames.length < plan.times.length ? `，缺 ${plan.times.length - frames.length} 帧` : ''}）`,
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
          lease = await evidence.acquire(sessionKey, vid)
          if (!lease) return { ok: false, message: '找不到该记录，请先 understand 或用 list 查看。' }
          const { rec } = lease
          const sheetIdx = args?.sheetIndex ?? 1
          const cellIdx = args?.cellIndex ?? 1
          if (![sheetIdx, cellIdx].every(i => Number.isInteger(i) && i > 0)) throw new Error('宫格和单元编号必须是正整数')
          const sheet = rec.sheets.find((s) => s.index === sheetIdx)
          if (!sheet) return { ok: false, message: `没有第 ${sheetIdx} 张宫格（共 ${rec.sheets.length} 张）` }
          if (cellIdx < 1 || cellIdx > sheet.times.length) {
            return { ok: false, message: `第 ${sheetIdx} 张只有 ${sheet.times.length} 格` }
          }
          const t = sheet.times[cellIdx - 1]
          const frame = rec.frames.find((f) => f.t === t)
          if (!frame || !await contained(rec.workDir, frame.path)) {
            return { ok: false, message: `时间 ${fmtTime(t)} 的原始帧不在了，请重新 understand。` }
          }
          const ff = await findFfmpeg()
          if (!ff) return { ok: false, message: '找不到 ffmpeg' }
          const out = join(rec.workDir, `zoom_s${sheetIdx}_c${cellIdx}.png`)
          const tmp = await mkdtemp(join(rec.workDir, '.zoom-'))
          try {
            const target = join(tmp, 'frame.png')
            const r = await run(ff, [
              '-n', '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file',
              '-max_pixels', '67108864', '-i', frame.path, '-frames:v', '1', '-vf',
              "scale='min(6144,iw*3)':'min(6144,ih*3)':force_original_aspect_ratio=decrease:flags=lanczos", target,
            ], 60000, null, signal)
            signal?.throwIfAborted()
            if (r.code !== 0 || !existsSync(target)) throw new Error(`放大失败：${cleanError(r.stderr)}`)
            await rename(target, out)
          } finally { await rm(tmp, { force: true, recursive: true, maxRetries: 3 }) }
          return {
            ok: true,
            message: `已放大 宫格${sheetIdx} 第${cellIdx}格${rec.kind === 'images' ? '（第 ' + t + ' 张图' : '（时间 ' + fmtTime(t) + '）'}，最多 3×）：\n${out}\n用 read_image 读取。`,
            imagePath: out,
          }
        }

        /* ---------------- download ---------------- */
        if (action === 'download') {
          const url = String(args?.url || '').trim()
          const streamUrl = String(args?.streamUrl || '').trim()
          const audioUrl = String(args?.audioUrl || '').trim()
          const p = await doProbe()
          if (!p.ok) return { ok: false, message: safeText(p.message) }
          signal?.throwIfAborted()
          const info = p.info || p
          const pick = selectDownload(info, args)
          await mkdir(cfg.downloadDir, { recursive: true })
          const job = streamUrl
            ? startDirect({ ff: await findFfmpeg(), run, cfg, title: p.title, streamUrl, audioUrl,
              referer: args.referer || defaultReferer(url || streamUrl) })
            : await startPickDownload(url, info, pick, cfg)
          if (signal?.aborted) cancelJob(job.id)
          return session.started(sessionKey, job)
        }
        /* ---------------- list ---------------- */
        if (action === 'list') {
          const items = await evidence.list(sessionKey)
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
          const keepId = String(args?.videoId || '')
          const pruned = await evidence.cleanup(sessionKey, keepId, cfg.workTtlHours)
          const n = pruned.manual
          const extra = pruned && (pruned.entries + pruned.orphans) > 0
            ? ` 另外清理过期记录 ${pruned.entries} 条、孤儿工作目录 ${pruned.orphans} 个。` : ''
          return { ok: true, message: `清理了 ${n} 个视频的临时文件${keepId ? `（保留 ${keepId}）` : ''}。${extra}` }
        }

        return { ok: false, message: `未知 action：${action}` }
      } catch (e) {
        return { ok: false, message: signal?.aborted ? '已取消' : '执行出错：' + safeText(e?.message ?? e) }
      } finally {
        if (lease) await lease.release()
      }
    },
  }

  // 注册为 agent 工具
  ctx.effect(() => ctx.tools.register(toolDef))
  ctx.effect(() => () => { revision++; qrSession = null; cancelAllJobs(); probes.clear() })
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

          // Fixed, first-party artwork only. Remote artwork still goes through the raster-only proxy.
          if (req.method === 'GET' && (route === '/courtyard.webp' || route === '/courtyard-wide.webp')) {
            const art = await readFile(new URL('.' + route, import.meta.url))
            res.statusCode = 200
            res.setHeader('Content-Type', 'image/webp')
            res.setHeader('X-Content-Type-Options', 'nosniff')
            res.setHeader('Cache-Control', 'private, max-age=86400')
            res.end(art)
            return
          }
          if (req.method !== 'POST' && !['/image', '/jobs', '/history', '/state', '/settings', '/login/status', '/list'].includes(route)) {
            send(405, { ok: false, message: '请使用 POST' }); return
          }
          if (!['GET', 'POST'].includes(req.method)) { send(405, { ok: false, message: '不支持的请求方法' }); return }
          if (route === '/image') {
            const remote = u.searchParams.get('url') || ''
            if (remote) {
              try {
                const url = probes.photo(remote)
                if (!url) throw new Error('图片引用已过期')
                const img = await fetchRemoteImage(url)
                res.statusCode = 200
                res.setHeader('Content-Type', img.type)
                res.setHeader('X-Content-Type-Options', 'nosniff')
                res.setHeader('Cache-Control', 'private, max-age=600')
                res.end(img.body)
              } catch {
                res.statusCode = 404
                res.end('not found')
              }
              return
            }
            const raw = u.searchParams.get('p') || ''
            const abs = resolve(raw)
            if (!/\.(jpe?g|png|gif|webp|avif)$/i.test(abs) || !await contained(WORK_DIR, abs)) { res.statusCode = 404; res.end('not found'); return }
            const stI = await stat(abs).catch(() => null)
            if (!stI?.isFile()) { res.statusCode = 404; res.end('not found'); return }
            const buf = await readFile(abs)
            const lowI = abs.toLowerCase()
            const mime = lowI.endsWith('.png') ? 'image/png'
              : lowI.endsWith('.webp') ? 'image/webp'
                : lowI.endsWith('.avif') ? 'image/avif'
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
              const st2 = bili.hasCookie() ? await bili.loginStatus() : { login: false }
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
            send(200, { ok: true, jobs: listJobs() })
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
              const patch = await readJsonBody(req)
              if (Object.hasOwn(patch, 'biliCookie')) throw badRequest('请使用专用登录入口')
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
            const raw = (await readJsonBody(req)).path
            if (!raw || typeof raw !== 'string') { send(400, { ok: false, message: '缺少路径' }); return }
            const abs = resolve(raw)
            const cfgO = await loadConfig()
            const okDir = isWithin(cfgO.downloadDir, abs) || isWithin(WORK_DIR, abs)
            if (!okDir) { send(400, { ok: false, message: '路径不在允许范围' }); return }
            if (!existsSync(abs)) { send(400, { ok: false, message: '路径不存在（可能已被移动或删除）' }); return }
            if (!await contained(cfgO.downloadDir, abs) && !await contained(WORK_DIR, abs)) throw badRequest('真实路径不在允许范围')
            // Windows 下 explorer 用单参数 `/select,"<abs>"`（windowsVerbatimArguments）传递；
            // 文件名含引号/换行/控制字符会破坏该参数，直接拒绝而不是拼进命令行。
            if (process.platform === 'win32' && /["\r\n\0]/.test(abs)) {
              send(400, { ok: false, message: '路径包含不支持的字符，无法在资源管理器中定位' })
              return
            }
            const cmd = process.platform === 'win32' ? 'explorer.exe' : (process.platform === 'darwin' ? 'open' : 'xdg-open')
            // Windows：explorer 对 `/select,` 后紧跟引号路径的单参数形式才会真正选中文件（两个参数只会打开目录）
            const folder = (await stat(abs)).isDirectory() ? abs : dirname(abs)
            const args = process.platform === 'win32' ? [`/select,"${abs}"`] : [folder]
            try {
              const opts = { detached: true, stdio: 'ignore', windowsHide: false }
              // 必须原样传递参数：Node 默认会给含引号的参数再转义，explorer 会把它当成普通路径（只打开文档/目录）
              if (process.platform === 'win32') opts.windowsVerbatimArguments = true
              await new Promise((resolve, reject) => {
                const child = spawn(cmd, args, opts)
                child.once('error', reject)
                child.once('spawn', () => { child.unref(); resolve() })
              })
            } catch { send(500, { ok: false, message: '无法启动系统文件管理器' }); return }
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
            try { webUrl(url) } catch (e) { throw badRequest(e.message) }
            const p = await panelProbe(url)
            if (!p.ok) { send(200, { ok: false, message: p.message }); return }
            const info = probes.put(url, p.info)
            send(200, { ok: true, info, title: info.title, duration: info.duration, source: info.source })
            return
          }

          if (route === '/download' && req.method === 'POST') {
            const b = await readJsonBody(req)
            const url = String(b.url || '').trim()
            try { webUrl(url) } catch (e) { throw badRequest(e.message) }
            let info = probes.get(url, b.info?.ref)
            if (!info) {
              const p = await panelProbe(url)
              if (!p.ok) { send(200, { ok: false, message: p.message }); return }
              info = p.info
            }
            let pick
            try { pick = selectDownload(info, b) } catch (e) { throw badRequest(e.message) }
            const cfgD = await loadConfig()
            const job = await startPickDownload(url, info, pick, cfgD)
            send(200, { ok: true, job })
            return
          }

          if (route === '/cancel' && req.method === 'POST') {
            const b = await readJsonBody(req)
            send(200, { ok: cancelJob(String(b.id || '')) })
            return
          }

          if (route === '/login' && req.method === 'POST') {
            const b = await readJsonBody(req)
            const raw = String(b.cookie || '').trim()
            if (!raw) { send(400, { ok: false, message: '请输入 Cookie' }); return }
            const cookie = /sessdata=/i.test(raw) ? raw.replace(/^cookie:\s*/i, '') : 'SESSDATA=' + raw
            const before = revision
            const login = await bili.loginStatus(cookie).catch(() => ({ login: false }))
            if (!login.login || before !== revision) { send(200, { ok: false, login: { login: false } }); return }
            await writeSettings({ biliCookie: cookie })
            bili.setCookie(cookie)
            send(200, { ok: true, login })
            return
          }

          if (route === '/logout' && req.method === 'POST') {
            revision++
            probes.clear()
            bili.setCookie('')
            const cfgL = await loadConfig()
            // 同时清掉 cookies 文件里的 B 站域 cookie，否则下一次 prepare 会把 SESSDATA 重新装回来
            let stripErr = ''
            for (const f of new Set([String(cfgL.cookiesFile || ''), join(STATE_DIR, 'cookies.txt')])) {
              if (!f || !existsSync(f)) continue
              try {
                const raw = await readFile(f, 'utf8')
                const next = stripCookiesForDomain(raw, (d) => /(^|\.)bilibili\.com$/i.test(d))
                if (next !== raw) await atomicWrite(f, next)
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
                if (!name0 || /[\t\r\n]/.test(name0 + value)) continue
                rows.push(['.' + host, 'TRUE', '/', 'TRUE', String(expires), name0, value].join('\t'))
              }
              if (!rows.length) { send(400, { ok: false, message: '没解析出任何 cookie' }); return }
              out = '# Netscape HTTP Cookie File\n' + rows.join('\n') + '\n'
            }
            await mkdir(STATE_DIR, { recursive: true })
            const target = join(STATE_DIR, 'cookies.txt')
            await atomicWrite(target, out)
            await writeSettings({ cookiesFile: target, cookiesFromBrowser: '', biliCookie: '' })
            // 立即让内存里的 B 站 Cookie 生效，不等下一次 prepare
            const cfgNew = await loadConfig()
            await prepareEngines(cfgNew, cfgNew.ffmpegPath || '').catch(() => {})
            send(200, { ok: true })
            return
          }

          if (route === '/qr/start' && req.method === 'POST') {
            try {
              const pending = {}
              qrSession = pending
              const { url: qrUrl, key } = await bili.qrGenerate()
              if (pending !== qrSession) throw new Error('二维码已更新，请重新打开')
              qrSession = { key, expires: Date.now() + 180000 }
              const svg = encodeQrSvg(qrUrl, { scale: 4, margin: 4, dark: '#111', light: '#fff' })
              send(200, { ok: true, key, svg })
            } catch (e) {
              send(200, { ok: false, message: safeText(e?.message || e) })
            }
            return
          }

          if (route === '/qr/poll' && req.method === 'POST') {
            const b = await readJsonBody(req)
            const key = String(b.key || '')
            if (!key) { send(400, { ok: false, message: '缺少 key' }); return }
            const current = qrSession
            if (current?.key !== key || current.expires <= Date.now()) { send(200, { ok: true, state: 'expired' }); return }
            const before = revision
            const result = await bili.qrPoll(key)
            if (result.state !== 'ok') { send(200, { ok: true, state: result.state, message: result.message || '' }); return }
            const login = await bili.loginStatus(result.cookie || '').catch(() => ({ login: false }))
            if (!login.login || before !== revision || current !== qrSession) { send(200, { ok: false, state: 'unknown', message: '登录状态已变化或无效，请重试' }); return }
            qrSession = null
            await writeSettings({ biliCookie: result.cookie })
            bili.setCookie(result.cookie)
            send(200, { ok: true, state: 'ok', login })
            return
          }

          const body = req.method === 'POST' ? await readJsonBody(req) : {}
          const map = { '/understand': 'understand', '/zoom': 'zoom', '/list': 'list', '/cleanup': 'cleanup' }
          const action = map[route]
          if (!action) { send(404, { ok: false, message: 'unknown route ' + route }); return }
          const result = await toolDef.execute({ ...body, action })
          send(200, result)
        } catch (e) {
          try {
            res.statusCode = [400, 413].includes(e.statusCode) ? e.statusCode : 500
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ ok: false, message: safeText(e?.message || e) }))
          } catch { /* 连接已断 */ }
        }
      },
    }))
  }
}

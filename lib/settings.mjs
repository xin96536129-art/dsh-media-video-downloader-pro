import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { atomicWrite, readJson, serial } from './storage.mjs'

const HOME = homedir()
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

export function normalizeProxy(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw
  return 'http://' + raw
}

const SETTINGS_KEYS = new Set([
  'downloadDir', 'cookiesFile', 'cookiesFromBrowser', 'proxy', 'ffmpegPath', 'ytdlpPath',
  'browserPath', 'browserTimeoutMs', 'maxFrames', 'minFrames', 'sheetCanvas', 'sheetCells',
  'jpegQuality', 'workTtlHours', 'biliCookie',
])
const BROWSER_NAMES = new Set(['chrome', 'edge', 'firefox', 'brave', 'chromium', 'opera', 'vivaldi', 'safari'])
export function isBrowserName(name) { return BROWSER_NAMES.has(name) }
const NUMERIC_SETTINGS = {
  maxFrames: [1, 500, '最大帧数'],
  minFrames: [1, 120, '最小帧数'],
  sheetCanvas: [256, 4096, '宫格画布边长'],
  sheetCells: [1, 16, '宫格格数'],
  jpegQuality: [1, 10, 'JPEG 质量'],
  workTtlHours: [0, 720, '临时文件保留小时数'],
  browserTimeoutMs: [3000, 180000, '浏览器超时'],
}

// /state and yt-dlp must use the same source, even for a stale file path.
export function cookieOptions({ cookiesFile, cookiesFromBrowser }) {
  if (cookiesFile) {
    if (statSync(cookiesFile, { throwIfNoEntry: false })?.isFile()) return { source: 'file', args: ['--cookies', cookiesFile] }
  } else if (cookiesFromBrowser) return { source: 'browser', args: ['--cookies-from-browser', cookiesFromBrowser] }
  return { source: 'none', args: [] }
}

export function settingsStore(file, invalidate) {
  const update = serial()
  async function loadConfig() {
    const parsed = await readJson(file, {})
    const merged = { ...DEFAULT_CONFIG, ...parsed }
    // Legacy clients could persist both sources. Respect the file shown in the
    // panel; a missing file must not silently switch to a browser account.
    if (merged.cookiesFile) merged.cookiesFromBrowser = ''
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
    return merged
  }

  function publicSettings(cfg) {
    return Object.fromEntries([...SETTINGS_KEYS].filter(k => k !== 'biliCookie').map(k => [k, cfg[k]]))
  }
  async function readSettings() { return publicSettings(await loadConfig()) }

  function writeSettings(patch, beforeCommit) {
    return update(async () => {
      const next = validate(await loadConfig(), patch)
      await atomicWrite(file, JSON.stringify(next, null, 2), beforeCommit)
      invalidate()
      return publicSettings(next)
    })
  }
  return { loadConfig, readSettings, writeSettings }
}

function validate(cur, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('设置格式不正确')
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
  if (clean.cookiesFile && clean.cookiesFromBrowser) throw new Error('Cookie 文件和浏览器来源只能选择一种')
  if (clean.cookiesFile) {
    if (!statSync(clean.cookiesFile).isFile()) throw new Error('Cookie 文件不能是目录')
    clean.cookiesFromBrowser = ''
  }
  if (clean.cookiesFromBrowser) {
    const browserName = clean.cookiesFromBrowser.split(':')[0].toLowerCase()
    if (!isBrowserName(browserName)) throw new Error('不支持的浏览器')
    clean.cookiesFile = ''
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
  return next
}

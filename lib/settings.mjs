import { existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { lstat, readFile, realpath, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { atomicWrite, readJson, serial } from './storage.mjs'
import { secretStore } from './secrets.mjs'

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
  cookieText: '',
  browserPath: '',
  browserTimeoutMs: 25000,
}

export function normalizeProxy(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw
  return 'http://' + raw
}

export function proxyEndpoint(value) {
  if (!value) return ''
  try {
    const { protocol, host } = new URL(normalizeProxy(value))
    return host && /^(?:https?|socks[45]h?):$/.test(protocol) ? `${protocol}//${host}` : ''
  } catch { return '' }
}

function protectedProxy(raw) {
  if (!raw) return false
  const endpoint = proxyEndpoint(raw)
  return !endpoint || ![endpoint, endpoint + '/'].includes(normalizeProxy(raw))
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
export function cookieOptions({ cookiesFile, cookiesFromBrowser, cookieText }) {
  if (cookiesFile) {
    // Never offer a directly executable argument containing the original jar.
    if (statSync(cookiesFile, { throwIfNoEntry: false })?.isFile()) return { source: 'file', args: [] }
  } else if (cookieText) return { source: 'file', args: [] }
  else if (cookiesFromBrowser) return { source: 'browser', args: ['--cookies-from-browser', cookiesFromBrowser] }
  return { source: 'none', args: [] }
}

export function settingsStore(file, invalidate, vault = secretStore()) {
  const update = serial()
  const mirror = join(dirname(file), 'cookies.txt')
  const visitor = join(dirname(file), 'ttwid.json')
  const reserved = [mirror, visitor, file]
  const oldImport = Symbol('legacy-import')
  async function load() {
    const parsed = await readJson(file, {})
    const { protectedValues, ...publicConfig } = parsed
    const secrets = await vault.read(protectedValues)
    const merged = { ...DEFAULT_CONFIG, ...publicConfig, ...secrets }
    merged.secretStorage = Object.keys(secrets).length ? protectedValues.type : 'none'
    // Prior versions stored pasted imports at this reserved path. Read it only
    // when referenced; an orphaned cache must never become a credential source.
    if (merged.cookiesFile && !relative(mirror, merged.cookiesFile)) {
      const info = await lstat(mirror).catch(e => { if (e.code !== 'ENOENT') throw e })
      if (info && !info.isFile()) throw new Error('旧版 Cookie 缓存不是普通文件，请检查数据目录')
      merged.cookieText = info ? await readFile(mirror, 'utf8') : ''
      merged.cookiesFile = merged.cookiesFromBrowser = ''
      Object.defineProperty(merged, oldImport, { value: true })
    }
    // Legacy clients could persist both sources. Respect the file shown in the
    // panel; a missing file must not silently switch to a browser account.
    if (merged.cookiesFile) merged.cookieText = ''
    if (merged.cookiesFile || merged.cookieText) merged.cookiesFromBrowser = ''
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
    const data = Object.fromEntries([...SETTINGS_KEYS].filter(k => k !== 'biliCookie').map(k => [k, cfg[k]]))
    data.proxy = proxyEndpoint(cfg.proxy)
    data.proxyProtected = protectedProxy(cfg.proxy)
    data.hasImportedCookies = Boolean(cfg.cookieText)
    data.hasSavedLogin = Boolean(cfg.biliCookie)
    data.needsMigration = cfg.secretStorage === 'none' && (data.hasSavedLogin || data.hasImportedCookies || data.proxyProtected)
    data.secretStorage = cfg.secretStorage
    return data
  }
  const loadConfig = () => update(load)
  async function readSettings() { return publicSettings(await loadConfig()) }

  // Only retire the old plugin-owned paths. Never write, rename or unlink a
  // configured external file, even during logout. Do not follow legacy links.
  async function retire(path) {
    try {
      if ((await lstat(path)).isFile()) await unlink(path)
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error('新配置已保存，但旧版登录缓存清理失败，请检查数据目录权限')
    }
  }

  function writeSettings(patch, beforeCommit) {
    return update(async () => {
      const previous = await load()
      const next = validate(previous, patch)
      const sourceChange = ['cookieText', 'cookiesFile', 'cookiesFromBrowser'].some(key => Object.hasOwn(patch, key))
      if (sourceChange) {
        if (patch.cookiesFile) {
          const target = await realpath(next.cookiesFile)
          for (const name of reserved) {
            const reservedPath = await realpath(name).catch(e => { if (e.code !== 'ENOENT') throw e })
            if (reservedPath && !relative(target, reservedPath)) throw new Error('请选择插件状态文件之外的 Cookie 文件')
          }
        }
        if (!Object.hasOwn(patch, 'cookieText')) next.cookieText = ''
        if (!Object.hasOwn(patch, 'biliCookie')) next.biliCookie = ''
      }
      const { biliCookie, cookieText, secretStorage, ...disk } = next
      const privateFields = {}
      if (biliCookie) privateFields.biliCookie = biliCookie
      if (cookieText) privateFields.cookieText = cookieText
      if (protectedProxy(next.proxy)) { privateFields.proxy = next.proxy; disk.proxy = '' }
      const stage = await vault.stage(privateFields)
      disk.protectedValues = stage.record
      await atomicWrite(file, JSON.stringify(disk, null, 2), beforeCommit)
      stage.commit()
      next.secretStorage = stage.record?.type || 'none'
      invalidate()
      if (sourceChange || previous[oldImport]) {
        try {
          await retire(mirror)
          await retire(visitor)
        } catch (err) {
          err.settingsCommitted = true
          throw err
        }
      }
      return publicSettings(next)
    })
  }
  return { loadConfig, readSettings, writeSettings, clearSecrets: vault.clear }
}

function validate(cur, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('设置格式不正确')
  const clean = {}
  for (const [k, v] of Object.entries(patch)) {
    if (!SETTINGS_KEYS.has(k) && k !== 'cookieText') throw new Error('未知设置项')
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
  if ('cookieText' in clean && typeof clean.cookieText !== 'string') throw new Error('Cookie 必须是文本')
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
      if (!u.hostname || /[\x00-\x1f]/.test(clean.proxy) || !/^(https?:|socks[45]h?:)$/i.test(u.protocol)) throw new Error('代理仅支持 http / https / socks')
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

/** Shared executable discovery, settings invalidation and child process lifetime. */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'
import { evidenceStore } from './storage.mjs'
import { settingsStore, normalizeProxy, cookieOptions } from './settings.mjs'
import { DSH_HOME, STATE_ROOT as STATE_DIR } from './engines/paths.mjs'
import { findFfmpeg as locateFfmpeg } from './engines/ffmpeg.mjs'
import { safeText } from './protocol.mjs'

const HOME = homedir()
const PROFILE = process.env.DSH_PROFILE || 'desktop'
const CONFIG_PATH = join(STATE_DIR, 'config.json')
// 默认放系统临时目录；测试可通过 VLENS_WORK_DIR 指向隔离目录（避免清理到真实会话的工作目录）
const WORK_DIR = process.env.VLENS_WORK_DIR || join(tmpdir(), 'dsh-media-video-downloader-pro')

/** 本插件自己是自带 yt-dlp 的：vendor/ 随包分发。 */
const SELF_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SELF_VENDOR = join(SELF_ROOT, 'vendor')

/** 兼容：老版本复用 dsh-yt-downloader 的 vendor；两者都在时优先用自己的。 */
const YTD_PLUGIN_DIR = join(DSH_HOME, 'profiles', PROFILE, 'node_modules', 'dsh-yt-downloader')

const evidence = evidenceStore(STATE_DIR, WORK_DIR)
let binaries = new Map()
const { loadConfig, readSettings, writeSettings: persistSettings } = settingsStore(CONFIG_PATH, () => {
  binaries = new Map()
  proxyCache = null
  proxyCacheAt = 0
})

// Cache the promise in the current generation *before* awaiting discovery. A late
// result cannot repopulate a cache cleared by an intervening settings change.
function cached(discover) {
  return () => {
    const cache = binaries
    if (!cache.has(discover)) cache.set(discover, discover().catch(error => { cache.delete(discover); throw error }))
    return cache.get(discover)
  }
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
const resolveYtdlp = cached(async () => {
  const cfg = await loadConfig()
  if (cfg.ytdlpPath && existsSync(cfg.ytdlpPath)) {
    return { kind: 'binary', path: cfg.ytdlpPath, vendor: '' }
  }
  // 优先本插件自带的 vendor/（随包分发，删掉其它插件也不影响）
  for (const vendor of [SELF_VENDOR, join(YTD_PLUGIN_DIR, 'vendor')]) {
    if (existsSync(join(vendor, 'yt_dlp', '__main__.py'))) {
      const py = await findPython()
      if (py) {
        return { kind: 'module', path: py, vendor }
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
      return { kind: 'binary', path: bin, vendor: '' }
    }
  }
  return { kind: 'none', path: '', vendor: '' }
})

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

async function resolveProxy(cfg) {
  if (cfg.proxy) return { url: normalizeProxy(cfg.proxy), source: 'manual' }
  const now = Date.now()
  if (proxyCache !== null && now - proxyCacheAt < 30000) return proxyCache
  const system = await readSystemProxy()
  proxyCache = system.enabled ? { url: normalizeProxy(system.server), source: 'system' } : { url: '', source: 'none' }
  proxyCacheAt = now
  return proxyCache
}

const findFfmpeg = cached(async () => {
  const cfg = await loadConfig()
  return locateFfmpeg(cfg.ffmpegPath, [
    join(HOME, '.pyffmpeg', 'bin'),
    join(SELF_VENDOR, 'bin'),
    join(YTD_PLUGIN_DIR, 'vendor', 'bin'),
  ])
})

const findFfprobe = cached(async () => {
  const ff = await findFfmpeg()
  if (!ff) return ''
  const probe = join(dirname(ff), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
  if (existsSync(probe)) return probe
  const r = await run(process.platform === 'win32' ? 'where' : 'which', ['ffprobe'], 10000)
  return r.code === 0 ? (r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '') : ''
})

async function ytdlpBaseArgs(config) {
  const cfg = config || await loadConfig()
  const proxy = await resolveProxy(cfg)
  const args = ['--no-colors', '--no-warnings', '--newline']
  if (proxy.url) args.push('--proxy', proxy.url)
  args.push(...cookieOptions(cfg).args)
  args.push('--extractor-retries', '6', '--retry-sleep', '2')
  return args
}

async function ytdlpRuntime(config) {
  return { resolved: await resolveYtdlp(), invoke: ytdlpInvocation, base: await ytdlpBaseArgs(config), kill: killChildTree }
}

export {
  WORK_DIR, evidence, loadConfig, readSettings, persistSettings, run, cleanError,
  resolveYtdlp, ytdlpInvocation, ytdlpBaseArgs, ytdlpRuntime, findFfmpeg, findFfprobe, resolveProxy,
}

#!/usr/bin/env node
/**
 * 发布前隐私审计（零依赖，可跨平台）。
 *
 * 扫描源码目录或解包后的发布目录：
 *   - 禁止文件名：运行态 cookies / ttwid / config / browser-profile / 日志 / 图片 /
 *     __pycache__ / *.pyc / 私有密钥 / 凭据文件
 *   - 通用内容模式：个人用户目录、本机 DSH/工作区路径、本地测试目录、个人邮箱、
 *     真实 Cookie 赋值、GitHub/npm token、私钥
 *   - 可选 --markers <file>：本机私有标识清单（不入库），命中只报路径/规则，不打印敏感值
 *
 * 用法：
 *   node scripts/privacy-audit.mjs [scanRoot] [--markers <file>] [--json]
 * 默认 scanRoot 为插件根目录。退出码非 0 表示发现命中。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
let scanRoot = defaultRoot
let markersPath = ''
let json = false
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a === '--markers') { markersPath = args[++i] || '' }
  else if (a === '--json') json = true
  else if (a === '--help' || a === '-h') { console.log('usage: node scripts/privacy-audit.mjs [scanRoot] [--markers <file>] [--json]'); process.exit(0) }
  else if (!a.startsWith('--')) scanRoot = resolve(a)
}
scanRoot = resolve(scanRoot)
if (!existsSync(scanRoot)) { console.error('scan root not found: ' + scanRoot); process.exit(2) }

const FORBIDDEN_PATH = [
  ['python-bytecode-cache', /(^|[\\/])__pycache__([\\/]|$)/i],
  ['python-bytecode-file', /\.py[co]$/i],
  ['runtime-secret-or-state-file', /(^|[\\/])(?:cookies?\.txt|ttwid\.json|config\.json|\.npmrc|\.env(?:\.[^\\/]+)?|\.netrc|\.pypirc|auth\.json|credentials\.json|token\.json|browser-profile|id_rsa|id_ed25519)([\\/]|$)/i],
  ['private-key-file', /\.(?:pem|key|p12|pfx)$/i],
  ['log-file', /\.log$/i],
  ['image-or-screenshot', /\.(?:png|jpe?g|webp|gif|bmp|tiff?)$/i],
  ['archive-in-tree', /\.(?:zip|tgz|tar|gz)$/i],
]
const GENERIC_RULES = [
  ['windows-user-path', /[A-Za-z]:[\\/]+Users[\\/]+(?!you\b|<)[^\\/\s"'`]+/i],
  ['local-dsh-or-workspaces-path', /[A-Za-z]:[\\/]+(?:DSH|workspaces)(?:[\\/]|$)/i],
  ['local-test-dir', /\.vlens[-_]work(?:[\\/]|$)/i],
  ['personal-email', /\b[A-Za-z0-9._%+-]+@(?:gmail|googlemail|qq|foxmail|163|126|yeah|sina|sohu|outlook|hotmail|live|msn|icloud|me|mac|protonmail|proton|pm|yandex|aol)\.[A-Za-z]{2,}\b/i],
  ['cookie-value', /(?:SESSDATA|bili_jct|DedeUserID|buvid3|ttwid)=([A-Za-z0-9%._-]{20,})/i],
  ['token-or-key', /(?:ghp_|github_pat_|npm_)[A-Za-z0-9_]{20,}/],
  ['private-key-block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
]

const privateMarkers = []
if (markersPath) {
  if (!existsSync(markersPath)) { console.error('markers file not found: ' + markersPath); process.exit(2) }
  for (const line of readFileSync(markersPath, 'utf8').split(/\r?\n/)) {
    const m = line.trim()
    if (m && !m.startsWith('#')) privateMarkers.push(m.toLowerCase())
  }
}

const relPath = (p) => relative(scanRoot, p).split(sep).join('/')
const violations = []
let scannedFiles = 0
const walk = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue
    const abs = resolve(dir, e.name)
    const rel = relPath(abs) || e.name
    if (e.isDirectory()) { walk(abs); continue }
    if (!e.isFile()) continue
    scannedFiles += 1
    for (const [label, re] of FORBIDDEN_PATH) {
      if (re.test(rel)) violations.push({ path: rel, rule: label })
    }
    let text = ''
    try { text = readFileSync(abs).toString('utf8') } catch { continue }
    const vendorFile = /(^|\/)vendor\//.test(rel)
    for (const [label, re] of GENERIC_RULES) {
      // Upstream vendor code/binaries carry their own public author emails and build paths;
      // still scan vendor for local markers and for real secret-like patterns below.
      if (vendorFile && (label === 'windows-user-path' || label === 'personal-email')) continue
      if (re.test(text)) { violations.push({ path: rel, rule: label }) }
    }
    const lower = text.toLowerCase()
    for (const marker of privateMarkers) {
      if (lower.includes(marker)) { violations.push({ path: rel, rule: 'private-marker' }); break }
    }
  }
}
walk(scanRoot)

const unique = [...new Map(violations.map((v) => [v.rule + '|' + v.path, v])).values()]
if (json) {
  console.log(JSON.stringify({ root: scanRoot, scannedFiles, privateMarkerCount: privateMarkers.length, violations: unique }, null, 2))
} else {
  console.log(`privacy audit: root=${scanRoot} files=${scannedFiles} privateMarkers=${privateMarkers.length} violations=${unique.length}`)
  for (const v of unique) console.log(`  [${v.rule}] ${v.path}`)
}
process.exit(unique.length === 0 ? 0 : 1)

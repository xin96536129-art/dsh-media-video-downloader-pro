#!/usr/bin/env node
/**
 * 发布前隐私审计（零依赖，可跨平台）。
 *
 * 扫描源码目录或解包后的发布目录：
 *   - 禁止文件名：运行态 cookies / ttwid / config / browser-profile / 日志 / 图片 /
 *     __pycache__ / *.pyc / 私有密钥 / 凭据文件
 *   - 通用内容模式：个人用户目录、本机 DSH/工作区路径、本地测试目录、个人邮箱、
 *     真实 Cookie 赋值、GitHub/npm token、私钥
 *   - 可选 --markers <file>：本机私有标识清单（不入库），只报脱敏相对路径和规则名
 *
 * 用法：
 *   node scripts/privacy-audit.mjs [scanRoot] [--markers <file>] [--json]
 * 默认 scanRoot 为插件根目录。退出码：0 干净，1 命中，2 参数错误或检查不完整。
 */
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Two crops of the same metadata-free artwork. Replacements, copies and screenshots still fail.
const artHashes = new Map([
  ['lib/courtyard.webp', '7d968897fec8ea57ae903b96cc7c6230a424259f3bf5657901aa797ada70f424'],
  ['lib/courtyard-wide.webp', '3bbf6842dfc9c3ff42994c10d74554061376dc665725bff9aad96866b8ab1a8a'],
])
const FORBIDDEN_NAME = [
  ['python-bytecode-cache', /^__pycache__$/i],
  ['python-bytecode-file', /\.py[co]$/i],
  ['runtime-secret-or-state-file', /^(?:cookies?\.txt|ttwid\.json|config\.json|\.npmrc|\.env(?:\..+)?|\.netrc|\.pypirc|auth\.json|credentials\.json|token\.json|browser-profile|id_rsa|id_ed25519|(?:privacy-)?private-markers\.txt)$/i],
  ['private-key-file', /\.(?:pem|key|p12|pfx)$/i],
  ['log-file', /\.log$/i],
  ['image-or-screenshot', /\.(?:png|jpe?g|webp|gif|bmp|tiff?)$/i],
  ['archive-in-tree', /\.(?:zip|tgz|tar|gz)$/i],
]
const GENERIC_RULES = [
  ['windows-user-path', /[A-Za-z]:[\\/]+Users[\\/]+(?!you(?:[\\/\s"'`]|$)|<)[^\\/\s"'`]+/i],
  ['local-dsh-or-workspaces-path', /[A-Za-z]:[\\/]+(?:DSH|workspaces)(?:[\\/]|$)/i],
  ['local-test-dir', /\.vlens[-_]work(?:[\\/]|$)/i],
  ['personal-email', /\b[A-Za-z0-9._%+-]+@(?:gmail|googlemail|qq|foxmail|163|126|yeah|sina|sohu|outlook|hotmail|live|msn|icloud|me|mac|protonmail|proton|pm|yandex|aol)\.[A-Za-z]{2,}\b/i],
  ['cookie-value', /\b(?:SESSDATA|bili_jct|DedeUserID|buvid3|ttwid)["']?\s*[:=]\s*["']?[A-Za-z0-9%._+-]{20,}/i],
  ['token-or-key', /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,})/],
  ['private-key-block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
]

// yt-dlp 的公开作者邮箱和上游构建路径：只豁免已复核的原件及相应规则。
// 文本按 LF 计算，兼容 Git 自动换行；更新 vendor 后必须重新审核，私有标识始终检查。
const upstream = new Map([
  ['vendor/bin/yt-dlp.exe', ['windows-user-path', '2e9e528d9bfd90205ba7fef1fbac3c1bf3acce5a059c85bbac4c96d34e33531f']],
  ['vendor/share/doc/yt_dlp/README.txt', ['personal-email', '9cea04fff813972084bfeb22ee46e7cb70de929042813376c6e6c441b1f5a33b']],
  ['vendor/yt_dlp/extractor/archiveorg.py', ['personal-email', '766dde0affa4e6a09d335886ab751d9ae45005840277dbf30b89a8668fc3adb1']],
  ['vendor/yt_dlp/extractor/audius.py', ['personal-email', 'd66fce27620b337d897fd0103ca791c5af418134a41ded3f2495f7afd17cefb8']],
  ['vendor/yt_dlp/extractor/on24.py', ['personal-email', 'fde49f819fd16e6ad46b95f5d7242dcd778736d5579f521607a2768039cb57d2']],
  ['vendor/yt_dlp-2026.11.23.dist-info/METADATA', ['personal-email', 'a9b11ba7336b5ef61f48073b89caae899a1d6146f0ffe73b0609e93f79469e73']],
])
function upstreamException(rel, bytes) {
  const known = upstream.get(rel.slice(rel.lastIndexOf('/vendor/') + 1))
  if (!known) return
  const content = rel.endsWith('.exe') ? bytes : bytes.toString('utf8').replaceAll('\r\n', '\n')
  if (createHash('sha256').update(content).digest('hex') === known[1]) return known[0]
}

// 只允许这里定义的错误代码进入报告，不输出底层异常、绝对路径或参数值。
class AuditError extends Error {}
const normalize = text => text.toLowerCase().replace(/\\+/g, '/')

function loadMarkers(path) {
  let markers
  try {
    if (!lstatSync(path).isFile()) throw new Error()
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))
    if (text.includes('\0')) throw new Error()
    markers = text.split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'))
  } catch { throw new AuditError('unreadable-markers') }
  if (!markers.length) throw new AuditError('empty-markers')
  return markers.map(normalize)
}

function parse(args) {
  let root, markerFile
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--json') continue
    if (arg === '--markers' && !markerFile) {
      markerFile = args[++i]
      if (!markerFile || markerFile.startsWith('-')) throw new AuditError('missing-markers-argument')
    } else if (!arg || arg.startsWith('-') || root) throw new AuditError('invalid-arguments')
    else root = resolve(arg)
  }
  return { root: root || defaultRoot, markers: markerFile ? loadMarkers(markerFile) : [] }
}

function decode(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString('utf16le')
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes)
  return bytes.toString('utf8')
}

function scan({ root, markers }, report) {
  report.privateMarkerCount = markers.length
  let stat
  try { stat = lstatSync(root) } catch { throw new AuditError('unreadable-root') }
  if (stat.isSymbolicLink()) throw new AuditError('symbolic-link')
  if (!stat.isDirectory()) throw new AuditError('not-a-directory')

  function match(text, rules, exception) {
    for (const [rule, pattern] of GENERIC_RULES) {
      if (rule !== exception && pattern.test(text)) rules.add(rule)
    }
    if (markers.length) {
      const normalized = normalize(text)
      if (markers.some(m => normalized.includes(m))) rules.add('private-marker')
    }
  }

  let redacted = 0
  function walk(dir, prefix = '') {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) }
    catch { throw new AuditError('unreadable-directory') }
    for (const entry of entries) {
      const { name } = entry
      // 仅忽略源码根的 Git 元数据和依赖。链接（包括 Windows junction）一律报错且不跟随。
      if (!prefix && !entry.isSymbolicLink() && (name === '.git' || (name === 'node_modules' && entry.isDirectory()))) continue
      const abs = join(dir, name)
      const rel = prefix + name
      const rules = new Set()
      match(rel, rules)
      const safePath = rules.size || /[\x00-\x1f\x7f]/.test(rel) ? `<redacted:${++redacted}>` : rel
      for (const [rule, pattern] of FORBIDDEN_NAME) {
        if (pattern.test(name)) rules.add(rule)
      }
      if (entry.isSymbolicLink()) rules.add('symbolic-link')
      else if (entry.isFile()) {
        let bytes
        try { bytes = readFileSync(abs) } catch { throw new AuditError('unreadable-file') }
        report.scannedFiles++
        if (artHashes.has(rel) && createHash('sha256').update(bytes).digest('hex') === artHashes.get(rel)) {
          rules.delete('image-or-screenshot')
        }
        match(decode(bytes), rules, upstreamException(rel, bytes))
      } else if (!entry.isDirectory()) rules.add('unsupported-file-type')
      for (const rule of rules) report.violations.push({ path: safePath, rule })
      if (entry.isDirectory()) walk(abs, rel + '/')
    }
  }
  walk(root)
  if (!report.scannedFiles && !report.violations.length) throw new AuditError('empty-scan')
}

const args = process.argv.slice(2)
if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
  console.log('usage: node scripts/privacy-audit.mjs [scanRoot] [--markers <file>] [--json]')
} else {
  const report = { root: '.', scannedFiles: 0, privateMarkerCount: 0, violations: [] }
  try {
    scan(parse(args), report)
    process.exitCode = report.violations.length ? 1 : 0
  } catch (error) {
    report.violations.push({ path: '.', rule: error instanceof AuditError ? error.message : 'audit-error' })
    process.exitCode = 2
  }
  if (args.includes('--json')) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`privacy audit: root=. files=${report.scannedFiles} privateMarkers=${report.privateMarkerCount} violations=${report.violations.length}`)
    for (const v of report.violations) console.log(`  [${v.rule}] ${v.path}`)
  }
}

#!/usr/bin/env node
/**
 * dsh-media-video-downloader-pro 发布自检（零依赖）。
 * 用法：node scripts/selfcheck.mjs [--tests]
 * 只检查文件结构与元数据；--tests 会额外运行离线测试。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let failed = 0
let passed = 0
function ok(cond, label) {
  if (cond) { passed += 1; console.log('  ✓ ' + label) }
  else { failed += 1; console.log('  ✗ ' + label) }
}
function read(rel) { return readFileSync(resolve(root, rel), 'utf8') }

console.log('dsh-media-video-downloader-pro selfcheck\n')
for (const rel of [
  'package.json', 'lib/index.js', 'lib/folder-picker.mjs', 'lib/engines/acquire.mjs',
  'lib/engines/quality.mjs', 'lib/engines/media-meta.mjs', 'client.js',
  'cordis.patch.yml', 'README.md', 'README.en.md', 'CHANGELOG.md', 'LICENSE',
  'vendor',
]) ok(existsSync(resolve(root, rel)), '存在 ' + rel)

let pkg = {}
try { pkg = JSON.parse(read('package.json')) } catch { failed += 1; console.log('  ✗ package.json 不是合法 JSON') }
ok(pkg.name === 'dsh-media-video-downloader-pro', 'package name = dsh-media-video-downloader-pro')
ok(/^\d+\.\d+\.\d+/.test(String(pkg.version || '')), 'version 语义化版本号：' + pkg.version)
ok(pkg.type === 'module', 'type = module')
ok(pkg.main === './lib/index.js', 'main = ./lib/index.js')
ok(pkg.license === 'MIT', 'license = MIT')
ok(Boolean(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch === './cordis.patch.yml'), 'dsh.bundle.patch 指向 cordis.patch.yml')
ok(Boolean(pkg.dsh && pkg.dsh.engines && /^[><=~^0-9A-Za-z. -]+$/.test(String(pkg.dsh.engines.dsh || ''))), 'dsh.engines.dsh 兼容范围：' + (pkg.dsh && pkg.dsh.engines && pkg.dsh.engines.dsh))
ok(Boolean(pkg.dsh && pkg.dsh.client), 'dsh.client 已声明')
ok(Array.isArray(pkg.files) && pkg.files.includes('lib') && pkg.files.includes('client.js') && pkg.files.includes('cordis.patch.yml'), 'files 包含 lib / client.js / cordis.patch.yml')
ok(Array.isArray(pkg.files) && pkg.files.includes('README.md') && pkg.files.includes('README.en.md') && pkg.files.includes('CHANGELOG.md') && pkg.files.includes('LICENSE'), 'files 包含 README / 英文 README / CHANGELOG / LICENSE')
for (const k of ['dsh', 'dsh-plugin', 'deepseek-harness']) ok(Array.isArray(pkg.keywords) && pkg.keywords.includes(k), 'keywords 含 ' + k)
ok(pkg.scripts && pkg.scripts.selfcheck && pkg.scripts.test, 'scripts.selfcheck / scripts.test 已声明')

let patch = ''
try { patch = read('cordis.patch.yml') } catch { /* already reported */ }
ok(/insert:/.test(patch) && /name:\s*['"]?dsh-media-video-downloader-pro['"]?/.test(patch), 'cordis.patch.yml 有 insert 行并引用包名')

let readme = ''
try { readme = read('README.md') } catch { /* ignore */ }
for (const h of ['## 安装', '## 测试', '## 更新日志']) ok(readme.includes(h), 'README.md 含标题 ' + h)
ok(/```/.test(readme) && (readme.match(/```/g) || []).length >= 4, 'README.md 含安装/使用代码块')
let readmeEn = ''
try { readmeEn = read('README.en.md') } catch { /* ignore */ }
ok(readmeEn && readmeEn.includes('## Installation') && readmeEn.includes('## Testing'), 'README.en.md 含 Installation / Testing')
let changelog = ''
try { changelog = read('CHANGELOG.md') } catch { /* ignore */ }
ok(changelog.includes(pkg.version), 'CHANGELOG.md 含当前版本 ' + pkg.version)

let client = ''
try { client = read('client.js') } catch { /* ignore */ }
ok(client.includes('__ModuleLoader__.load') && client.includes("require('react')"), 'client.js 走 __ModuleLoader__ 且只依赖 react')
ok(!/#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/.test(client), 'client.js 无硬编码颜色字面量')
ok(client.includes("post('/folder-picker'") && client.includes("post('/settings'"), 'client.js 使用原生文件夹选择器并回写 /settings')

let index = ''
try { index = read('lib/index.js') } catch { /* ignore */ }
ok(index.includes("route === '/folder-picker'") && index.includes('pickFolder'), 'lib/index.js 暴露 POST /folder-picker')
ok(/["\r\n]/.test('"') && index.includes('路径包含不支持的字符'), '/open 有引号/换行路径防护')

// 隐私/成品自检：发布文本不得含本机路径、个人邮箱、恢复码或凭据；不得打包运行态 Cookie/配置。
// 通用隐私模式：检测任意用户目录/本机工作区路径、个人邮箱、真实 Cookie 值、token/私钥形态。
// 注意：这里不得写入任何具体个人标识或本机路径，否则自检代码本身就是泄露源。
const localMarkers = [
  /[A-Za-z]:[\\/]+Users[\\/]+(?!you\b|<)[^\\/\s"'`]+/i,
  /[A-Za-z]:[\\/]+(?:DSH|workspaces)(?:[\\/]|$)/i,
  /\.vlens[-_]work(?:[\\/]|$)/i,
  /\b[A-Za-z0-9._%+-]+@(?:gmail|googlemail|qq|foxmail|163|126|yeah|sina|sohu|outlook|hotmail|live|msn|icloud|me|mac|protonmail|proton|pm|yandex|aol)\.[A-Za-z]{2,}\b/i,
  /(?:SESSDATA|bili_jct|DedeUserID|buvid3|ttwid)=([A-Za-z0-9%._-]{20,})/i,
  /(?:ghp_|github_pat_|npm_)[A-Za-z0-9_]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]
const privacyFiles = ['package.json', 'client.js', 'cordis.patch.yml', 'README.md', 'README.en.md', 'CHANGELOG.md', 'LICENSE', 'scripts/selfcheck.mjs', 'scripts/privacy-audit.mjs']
const collectCode = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = resolve(dir, e.name)
    if (e.isDirectory()) collectCode(p)
    else if (/\.(js|mjs|json|md|yml|yaml)$/i.test(e.name)) privacyFiles.push(p)
  }
}
collectCode(resolve(root, 'lib'))
const privacyHits = []
for (const rel of privacyFiles) {
  const abs = resolve(root, rel)
  if (!existsSync(abs)) continue
  const text = readFileSync(abs, 'utf8')
  if (localMarkers.some((re) => re.test(text))) privacyHits.push(rel)
}
ok(privacyHits.length === 0, '发布文本不含本机路径、个人标识或凭据' + (privacyHits.length ? '：' + privacyHits.join(', ') : ''))

const privateRoot = readdirSync(root).filter((n) => /^(cookies?\.txt|ttwid\.json|config\.json|\.npmrc|\.env|browser-profile)$/i.test(n))
ok(privateRoot.length === 0, '插件目录不含运行态 cookies / 配置 / 浏览器 profile' + (privateRoot.length ? '：' + privateRoot.join(', ') : ''))

let pycacheDirs = 0
let pycFiles = 0
const walkVendor = (dir) => {
  if (!existsSync(dir)) return
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (e.name === '__pycache__') pycacheDirs += 1
      walkVendor(resolve(dir, e.name))
    } else if (/\.pyc$/i.test(e.name)) pycFiles += 1
  }
}
walkVendor(resolve(root, 'vendor'))
ok(pycacheDirs === 0 && pycFiles === 0, 'vendor 不含 Python 编译缓存（__pycache__ / *.pyc）')

const zipPath = resolve(root, '..', 'dsh-media-video-downloader-pro-' + pkg.version + '.zip')
if (existsSync(zipPath)) ok(statSync(zipPath).size > 1000000, '发布包存在：' + zipPath)

console.log(`\n结构自检：通过 ${passed} 项，失败 ${failed} 项`)

if (process.argv.includes('--tests')) {
  console.log('\n离线测试：')
  const tests = ['test/client-harness.mjs', 'test/client-source.mjs', 'test/regression.mjs', 'test/douyin-quality.mjs', 'test/quality.mjs', 'test/engine-selection.mjs', 'test/privacy.mjs', 'test/harness.mjs', 'test/api-harness.mjs']
  for (const t of tests) {
    const r = spawnSync(process.execPath, [resolve(root, t)], { cwd: root, encoding: 'utf8' })
    const line = (r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || ''
    ok(r.status === 0, t + ' → ' + line)
  }
}

process.exit(failed === 0 ? 0 : 1)

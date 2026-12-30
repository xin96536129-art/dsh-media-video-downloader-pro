#!/usr/bin/env node
/**
 * dsh-media-video-downloader-pro 发布自检（零依赖）。
 * 用法：node scripts/selfcheck.mjs [--markers <file>] [--tests]
 * 检查隐私、文件结构与元数据；--tests 会额外运行源码中的离线测试。
 */
import { existsSync, readFileSync } from 'node:fs'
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
// 先检查整个目录，再读元数据/运行用例。既检查退出码，也验证报告，避免脚本空跑被视为成功。
const args = process.argv.slice(2)
const auditArgs = args.filter(arg => arg !== '--tests')
const audit = spawnSync(process.execPath, [resolve(root, 'scripts/privacy-audit.mjs'), root, '--json', ...auditArgs], {
  encoding: 'utf8', // 保留调用者的 cwd，让相对 --markers 路径与独立审计一致。
})
let report
try { report = JSON.parse(audit.stdout) } catch { /* 不回显可能含本机路径或凭据的异常、子进程输出 */ }
const valid = !audit.error && !audit.signal && Array.isArray(report?.violations) && Number.isInteger(report.scannedFiles)
  && Number.isInteger(report.privateMarkerCount) && report.privateMarkerCount >= (auditArgs.includes('--markers') ? 1 : 0)
ok(valid, '隐私审计返回有效报告')
ok(valid && report.scannedFiles > 0 && [0, 1].includes(audit.status), '完成目录扫描（含子目录、脚本和 vendor）')
ok(valid && audit.status === 0 && !report.violations.length, '未发现敏感数据、禁止发布的文件或符号链接')
if (failed) {
  console.error('隐私审计未通过，已停止自检。请运行 node scripts/privacy-audit.mjs 查看脱敏报告；私有标识使用 --markers <file>。')
  process.exit(1)
}

for (const rel of [
  'package.json', 'lib/index.js', 'lib/folder-picker.mjs', 'lib/engines/acquire.mjs',
  'lib/engines/quality.mjs', 'lib/engines/media-meta.mjs', 'client.js',
  'lib/jobs.mjs', 'lib/storage.mjs', 'lib/protocol.mjs', 'lib/settings.mjs', 'lib/sheets.mjs', 'lib/media.mjs',
  'lib/ledger.mjs', 'lib/origin.mjs', 'lib/recovery.mjs',
  'lib/runtime.mjs', 'lib/tool.mjs', 'lib/probe.mjs', 'lib/panel-info.mjs', 'lib/downloads.mjs', 'lib/download-plan.mjs',
  'lib/media-access.mjs', 'lib/engines/ffmpeg.mjs', 'lib/engines/browser-session.mjs', 'lib/engines/cookies.mjs',
  'lib/secrets.mjs', 'lib/windows-privacy.mjs', 'lib/private-inputs.mjs', 'lib/ytdlp-session.mjs',
  'lib/http/index.mjs', 'lib/http/admission.mjs', 'lib/http/operations.mjs', 'lib/http/files.mjs', 'lib/http/login.mjs',
  'lib/engines/native-transfer.mjs', 'lib/engines/ytdlp-transfer.mjs', 'lib/engines/publish.mjs', 'vendor/yt_dlp/__main__.py',
  ...['index', 'manifest', 'local', 'album', 'bili', 'native', 'douyin-pin', 'extracted', 'saved', 'transport', 'request'].map(name => `lib/sources/${name}.mjs`),
  ...['index', 'paths', 'open', 'cold-index', 'edition-key', 'ingest', 'store', 'clock', 'aac-edit', 'visual', 'audio', 'text', 'history', 'delivery',
    'resources', 'planes', 'raster', 'native', 'embedded', 'movement', 'wave', 'atlas', 'landmarks', 'navigate', 'views',
    'board', 'concordance', 'episodes', 'replay', 'sketch'].map(name => `lib/observe/${name}.mjs`),
  'lib/observe/native-scan.py',
  'lib/courtyard.webp', 'lib/courtyard-wide.webp',
  'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'README.md', 'README.en.md', 'CHANGELOG.md', 'LICENSE',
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
ok(pkg.engines?.dsh === '>=0.3.0-rc.2' && !pkg.dsh?.engines, '顶层 engines.dsh 声明已验证的路由准入版本：' + pkg.engines?.dsh)
ok(Boolean(pkg.dsh && pkg.dsh.client), 'dsh.client 已声明')
const ships = pattern => Array.isArray(pkg.files) && pkg.files.includes(pattern)
ok(ships('locale/*.json') && pkg.exports?.['./locale/*.json'] === './locale/*.json', '打包并导出插件管理显示名称')
for (const [locale, title] of [['zh', 'DSH-Video-downloader-lens-pro'], ['en', 'DSH-Video-downloader-lens-pro']]) {
  let meta
  try { meta = JSON.parse(read(`locale/${locale}.json`)).meta } catch { /* reported below */ }
  ok(meta?.title === title && typeof meta.description === 'string' && meta.description.trim(), `${locale} 插件标题与说明`)
}
ok(['lib/**/*.js', 'lib/**/*.mjs', 'lib/courtyard.webp', 'lib/courtyard-wide.webp', 'client.js', 'cordis.patch.yml'].every(ships), '明确包含插件模块、插画和面板入口')
ok(ships('vendor/yt_dlp/**/*.py') && ships('!**/__pycache__/**') && ships('!**/*.py[co]') && !ships('vendor'), '只分发必要的供应商文件，不打包 Python 字节码缓存')
ok(ships('lib/observe/native-scan.py'), '包含按需启用的本机连续扫描程序')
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

let files = ''
try { files = read('lib/http/files.mjs') } catch { /* ignore */ }
ok(files.includes("'/folder-picker': { post:") && files.includes('pickFolder'), '面板暴露 POST /folder-picker')
ok(files.includes('/["\\r\\n\\0]/.test(abs)') && files.includes('路径包含不支持的字符'), '/open 有引号/换行路径防护')

console.log(`\n结构自检：通过 ${passed} 项，失败 ${failed} 项`)

if (args.includes('--tests')) {
  const runner = resolve(root, 'scripts/run-tests.mjs')
  if (!existsSync(runner) || !existsSync(resolve(root, 'test'))) {
    console.error('离线测试未运行：缺少 test/ 或测试入口。发布包不含测试，请使用完整源码。')
    process.exitCode = 1
  } else {
    const result = spawnSync(process.execPath, [runner], { cwd: root, stdio: 'inherit' })
    if (result.error || result.signal) console.error('离线测试执行异常')
    if (result.error || result.signal || result.status !== 0) process.exitCode = 1
  }
} else {
  console.log('仅检查包结构与隐私，未运行离线测试。完整源码可加 --tests 运行。')
}

if (failed) process.exitCode = 1

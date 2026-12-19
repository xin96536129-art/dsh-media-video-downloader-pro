/**
 * 隐私审计自测：验证 scripts/privacy-audit.mjs 真能识别本机路径/邮箱/token/私有标识/违禁文件。
 * 本测试源码内不写入任何真实的个人邮箱、本机路径或 token 字面量。
 */
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const audit = fileURLToPath(new URL('../scripts/privacy-audit.mjs', import.meta.url))
let passed = 0
function ok(cond, msg) { if (!cond) throw new Error(msg); passed += 1; console.log('  ✓ ' + msg) }

const base = await mkdtemp(join(tmpdir(), 'vlens-privacy-test-'))
const scanDir = join(base, 'scan')
const markersFile = join(base, 'private-markers.txt')
const marker = 'SecretWorkspaceXYZ'
const localPath = ['C:', 'Users', 'you-test', 'Desktop'].join('\\')
const email = 'test' + String.fromCharCode(64) + 'gmail' + '.' + 'com'
const token = 'ghp' + '_' + 'A'.repeat(30)
const cookie = 'fixture'.repeat(5)

function invoke(args, nodeArgs = []) {
  const result = spawnSync(process.execPath, [...nodeArgs, audit, ...args], { encoding: 'utf8' })
  if (result.error || result.signal) throw new Error('无法执行隐私测试')
  const output = (result.stdout + result.stderr).toLowerCase()
  for (const secret of [base, marker, token, email, cookie, 'you-test']) {
    if (output.includes(secret.toLowerCase())) throw new Error('隐私审计回显了敏感值或本机路径')
  }
  return result
}

function check(args, status, nodeArgs) {
  const result = invoke([...args, '--json'], nodeArgs)
  if (result.status !== status) throw new Error(`预期退出码 ${status}，实际为 ${result.status}`)
  const data = JSON.parse(result.stdout)
  return { ...data, has: (rule, path) => data.violations.some(v => v.rule === rule && (!path || v.path === path)) }
}

try {
  await mkdir(scanDir, { recursive: true })
  const clean = join(scanDir, 'clean.txt')
  await writeFile(clean, [['C:', 'Users', 'you', 'demo'].join('\\'), 'npm_config_update_notifier_enabled', 'aXb-value'].join('\n'))
  const r = invoke([scanDir])
  ok(r.status === 0 && /violations=0/.test(r.stdout), '干净目录通过隐私审计（exit 0）')

  await writeFile(markersFile, '# empty\n\n')
  for (const args of [['--markers'], ['--markers', markersFile], ['--markers', join(base, marker)], ['--markers', scanDir], ['--unknown'], [scanDir]]) {
    check([scanDir, ...args], 2)
  }
  ok(check([clean], 2).has('not-a-directory') && check([join(base, marker)], 2).has('unreadable-root'),
    '错误根目录、缺失或空标识清单、未知参数均以错误退出，不打印路径')

  // Windows 和 root 用户下 chmod 不保证失败；只在子进程注入确定性的读错误。
  for (const [method, rule] of [['readFileSync', 'unreadable-file'], ['readdirSync', 'unreadable-directory']]) {
    const hook = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const original = fs.${method};
      fs.${method} = (path, ...args) => {
        if (String(path).startsWith(process.argv[2])) throw new Error('${marker}')
        return original(path, ...args)
      }; syncBuiltinESMExports()`
    const preload = '--import=data:text/javascript;base64,' + Buffer.from(hook).toString('base64')
    ok(check([scanDir], 2, [preload]).has(rule), `${rule}：扫描不完整不能判成功，也不回显异常详情`)
  }

  await writeFile(markersFile, `\ufeff# aXb-value\r\n  ${marker}\r\na.b-value\r\nFolder\\Team\n`)
  const args = [scanDir, '--markers', markersFile]
  const empty = check(args, 0)
  ok(empty.privateMarkerCount === 3 && !empty.violations.length, '忽略注释、空行、BOM，标识按字面量而非正则匹配')
  await writeFile(join(scanDir, 'bad.txt'), [localPath, email, token, marker.toLowerCase(), JSON.stringify({ SESSDATA: cookie })].join('\n'))
  const bad = check(args, 1)
  ok(['windows-user-path', 'personal-email', 'token-or-key', 'cookie-value', 'private-marker'].every(rule => bad.has(rule, 'bad.txt')),
    '识别用户路径、个人邮箱、token、Cookie 及不区分大小写的私有标识')

  await writeFile(join(scanDir, `${marker}.txt`), 'safe')
  await writeFile(join(scanDir, `${email}.txt`), 'safe')
  await writeFile(join(scanDir, 'wide.txt'), '\ufefffolder/team', 'utf16le')
  const names = check(args, 1)
  ok(names.violations.filter(v => v.rule === 'private-marker').length === 3 && names.has('private-marker', 'wide.txt') &&
    names.violations.filter(v => v.rule === 'personal-email').length === 2 && invoke(args).status === 1,
    '文件名、UTF-16 和不同斜杠路径也命中；文本和 JSON 均不回显敏感值')

  const vendor = join(scanDir, 'vendor', 'yt_dlp', 'extractor')
  await mkdir(vendor, { recursive: true })
  await writeFile(join(vendor, 'archiveorg.py'), [localPath, email, marker].join('\n'))
  const modified = check(args, 1)
  ok(['windows-user-path', 'personal-email', 'private-marker'].every(rule => modified.has(rule, 'vendor/yt_dlp/extractor/archiveorg.py')),
    'vendor 同名文件内容变化后不可沿用上游豁免')

  await mkdir(join(scanDir, '__pycache__'))
  await mkdir(join(vendor, 'browser-profile'))
  const dirs = check(args, 1)
  ok(dirs.has('python-bytecode-cache', '__pycache__') && dirs.has('runtime-secret-or-state-file', 'vendor/yt_dlp/extractor/browser-profile'),
    '空缓存目录和嵌套的空浏览器目录也阻止发布')
  await writeFile(join(scanDir, '__pycache__', 'x.pyc'), 'x', 'utf8')
  await writeFile(join(scanDir, 'cookies.txt'), 'x', 'utf8')
  await writeFile(join(scanDir, 'shot.png'), 'x', 'utf8')
  await mkdir(join(scanDir, 'lib'), {recursive: true})
  await writeFile(join(scanDir, 'lib', 'courtyard.webp'), 'RIFFxxxxWEBP' + marker)
  const files = check(args, 1)
  ok(files.has('image-or-screenshot', 'lib/courtyard.webp') && files.has('private-marker', 'lib/courtyard.webp'),
    '同名替换插画仍触发截图与私有标记规则')
  ok(files.has('python-bytecode-file', '__pycache__/x.pyc') && files.has('runtime-secret-or-state-file', 'cookies.txt') && files.has('image-or-screenshot', 'shot.png'),
    '检测 *.pyc、Cookie 文件和截图')

  const outside = join(base, 'outside')
  const link = join(scanDir, 'link')
  await mkdir(outside)
  await writeFile(join(outside, 'secret.log'), marker)
  await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  const links = check(args, 1)
  ok(links.has('symbolic-link', 'link') && !links.has('log-file') && links.scannedFiles === files.scannedFiles && check([link], 2).has('symbolic-link'),
    '拒绝根或子目录符号链接和 junction，不跟随到外部内容')
} finally {
  await rm(base, { recursive: true, force: true, maxRetries: 3 })
}
console.log(`\n=== 通过 ${passed} 项 ===`)

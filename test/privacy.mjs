/**
 * 隐私审计自测：验证 scripts/privacy-audit.mjs 真能识别本机路径/邮箱/token/私有标识/违禁文件。
 * 本测试源码内不写入任何真实的个人邮箱、本机路径或 token 字面量。
 */
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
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
try {
  await mkdir(scanDir, { recursive: true })
  await writeFile(join(scanDir, 'clean.txt'), 'hello world\n', 'utf8')
  let r = spawnSync(process.execPath, [audit, scanDir], { encoding: 'utf8' })
  ok(r.status === 0 && /violations=0/.test(r.stdout), '干净目录通过隐私审计（exit 0）')

  const at = String.fromCharCode(64)
  const localPath = 'C:' + '\\' + 'Users' + '\\' + 'someone' + '\\' + 'Desktop'
  const email = 'test' + at + 'gmail' + '.' + 'com'
  const token = 'ghp' + '_' + 'A'.repeat(30)
  await writeFile(join(scanDir, 'bad.txt'), [localPath, email, token, marker].join('\n'), 'utf8')
  await writeFile(markersFile, marker + '\n', 'utf8')
  r = spawnSync(process.execPath, [audit, scanDir, '--markers', markersFile, '--json'], { encoding: 'utf8' })
  let data = null
  try { data = JSON.parse(r.stdout) } catch { /* ignore */ }
  const rules = new Set((data?.violations || []).map((v) => v.rule))
  ok(r.status === 1 && rules.has('windows-user-path') && rules.has('personal-email') && rules.has('token-or-key') && rules.has('private-marker'),
    '检测个人路径 / 个人邮箱 / token / 本机私有标识')
  ok(!String(r.stdout).includes(email) && !String(r.stdout).includes(token) && !String(r.stdout).includes(marker),
    '审计输出不回显命中的敏感值')

  await mkdir(join(scanDir, '__pycache__'), { recursive: true })
  await writeFile(join(scanDir, '__pycache__', 'x.pyc'), 'x', 'utf8')
  await writeFile(join(scanDir, 'cookies.txt'), 'x', 'utf8')
  await writeFile(join(scanDir, 'shot.png'), 'x', 'utf8')
  r = spawnSync(process.execPath, [audit, scanDir, '--json'], { encoding: 'utf8' })
  data = null
  try { data = JSON.parse(r.stdout) } catch { /* ignore */ }
  const rules2 = new Set((data?.violations || []).map((v) => v.rule))
  ok(r.status === 1 && rules2.has('python-bytecode-cache') && rules2.has('python-bytecode-file') && rules2.has('runtime-secret-or-state-file') && rules2.has('image-or-screenshot'),
    '检测 __pycache__ / *.pyc / cookies.txt / 图片截图等违禁文件')
} finally {
  await rm(base, { recursive: true, force: true })
}
console.log(`\n=== 通过 ${passed} 项 ===`)

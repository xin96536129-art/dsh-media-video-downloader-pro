#!/usr/bin/env node
// 旧入口保持原顺序且不可缺失；新离线用例按 test/*.test.mjs 命名，辅助模块不自动执行。
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const testDir = join(root, 'test')
const required = [
  'client-harness.mjs', 'client-source.mjs', 'regression.mjs',
  'douyin-quality.mjs', 'quality.mjs', 'engine-selection.mjs',
  'privacy.mjs', 'harness.mjs', 'api-harness.mjs',
]

function discover() {
  let entries
  try {
    entries = readdirSync(testDir, { withFileTypes: true })
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err
    throw new Error('缺少 test/ 目录。发布包不含测试，请在完整源码中运行；仅检查包结构请执行 node scripts/selfcheck.mjs。')
  }
  const files = entries.filter(entry => entry.isFile()).map(entry => entry.name)
  const missing = required.filter(name => !files.includes(name))
  if (missing.length) throw new Error(`test/ 缺少必需的测试文件：${missing.join(', ')}。请使用完整源码。`)
  return [...required, ...files.filter(name => name.endsWith('.test.mjs')).sort()]
}

function run(name) {
  // 每个脚本独占进程和临时目录，不继承宿主的配置、下载目录和工作区路径。
  const temp = mkdtempSync(join(tmpdir(), 'vlens-test-'))
  const home = join(temp, 'dsh')
  try {
    const result = spawnSync(process.execPath, [join(testDir, name)], {
      cwd: root, stdio: 'inherit',
      env: {
        ...process.env, HOME: temp, USERPROFILE: temp, TMP: temp, TEMP: temp, TMPDIR: temp,
        DSH_HOME: home, DSH_PROFILE: 'offline', DSH_PROFILE_DIR: join(home, 'profiles', 'offline'),
        VLENS_WORK_DIR: join(temp, 'work'), PYTHONDONTWRITEBYTECODE: '1',
      },
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(result.signal || `exit ${result.status}`)
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}

try {
  const tests = discover()
  let failed = 0
  for (const name of tests) {
    console.log(`\n--- test/${name} ---`)
    try { run(name) } catch (err) {
      failed += 1
      console.error(`✗ test/${name}：${err.message}`)
    }
  }
  console.log(`\n离线测试：通过 ${tests.length - failed} 个脚本，失败 ${failed} 个`)
  if (failed) process.exitCode = 1
} catch (err) {
  console.error(`离线测试未运行：${err.message}`)
  process.exitCode = 1
}

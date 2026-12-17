/**
 * 离线测试台：模拟 DSH 的 ctx，捕获插件注册的工具并直接调用 execute。
 * 用法：node harness.mjs <action> [json-args]
 */
import { pathToFileURL, fileURLToPath } from 'node:url'

// 冒烟脚本可能带着真实 DSH_HOME 运行：禁用启动自动清理，避免误删真实工作目录
process.env.VLENS_NO_AUTOPRUNE = '1'

const modPath = fileURLToPath(new URL('../lib/index.js', import.meta.url))
const mod = await import(pathToFileURL(modPath).href)

let captured = null
const ctx = {
  effect: (fn) => { fn() },
  tools: {
    register: (def) => { captured = def; return () => {} },
  },
  get: () => undefined,
}

mod.apply(ctx)

if (!captured) {
  console.error('FAIL: 插件没有注册任何工具')
  process.exit(1)
}

console.log('=== 工具已注册 ===')
console.log('name:', captured.name)
console.log('actions:', captured.parameters.properties.action.enum.join(', '))
console.log('required:', captured.parameters.required.join(', '))

const action = process.argv[2]
if (!action) {
  console.log('\n（只做注册检查，未执行）')
  process.exit(0)
}

let args = {}
if (process.argv[3]) {
  try {
    if (process.argv[3].startsWith('@')) {
      const { readFileSync } = await import('node:fs')
      args = JSON.parse(readFileSync(process.argv[3].slice(1), 'utf8'))
    } else {
      args = JSON.parse(process.argv[3])
    }
  } catch (e) {
    console.error('参数不是合法 JSON:', e.message); process.exit(1)
  }
}
args.action = action

console.log(`\n=== 执行 action=${action} ===`)
const t0 = Date.now()
try {
  const result = await captured.execute(args)
  const ms = Date.now() - t0
  console.log(`耗时: ${(ms / 1000).toFixed(1)}s`)
  console.log('\n--- ok:', result.ok, '---')
  console.log(result.message)
  for (const [k, v] of Object.entries(result)) {
    if (k === 'ok' || k === 'message') continue
    console.log(`\n[${k}]\n${v}`)
  }
  // 渲染路径也能跑
  const blocks = captured.output.render(args, result)
  console.log('\n--- render() 产出', blocks.length, '个 block ---')
} catch (e) {
  console.error('执行抛错:', e)
  process.exit(1)
}

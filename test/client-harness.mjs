/**
 * 前端测试台：模拟 __ModuleLoader__ + React，验证 client.js 能正确注册侧栏与主面板。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const code = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

const registered = []
const injected = []
const errors = []

// 最小 React 桩
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useRef: (v) => ({ current: v }),
}

const ctx = {
  slots: {
    register: (meta, comp) => {
      registered.push({ meta, comp })
      return () => {}
    },
    inject: (name, fn) => {
      injected.push(name)
      try { fn() } catch (e) { errors.push('inject(' + name + '): ' + e.message) }
    },
  },
  locale: { t: (k) => k },
}

const sandbox = {
  window: {
    __ModuleLoader__: {
      load: (def) => {
        try {
          const mod = def.factory((name) => {
            if (name === 'react') return React
            throw new Error('unknown module: ' + name)
          })
          mod.apply(ctx)
          sandbox.__mod = mod
        } catch (e) {
          errors.push('factory: ' + e.message)
        }
      },
    },
  },
  console,
  fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
  encodeURIComponent,
  String,
  Object,
  Array,
  Math,
  Number,
  JSON,
}

vm.createContext(sandbox)
try {
  vm.runInContext(code, sandbox)
} catch (e) {
  console.error('FAIL 运行 client.js:', e.message)
  process.exit(1)
}

const mod = sandbox.__mod
console.log('=== 模块导出 ===')
console.log('name:', mod && mod.name)
console.log('inject:', mod && JSON.stringify(mod.inject))
console.log('apply:', mod && typeof mod.apply)

console.log('\n=== 注册结果 ===')
console.log('slots.inject 调用:', injected.join(', ') || '(无)')
for (const r of registered) {
  console.log('  slot:', r.meta.name, ' id/key:', r.meta.id || r.meta.key, ' order:', r.meta.order, ' comp:', typeof r.comp)
  if (typeof r.meta.label === 'function') {
    console.log('        label() ->', r.meta.label())
  }
}

if (errors.length) {
  console.log('\n=== 错误 ===')
  for (const e of errors) console.log('  ' + e)
}

const okShape =
  registered.length === 2 &&
  registered.some((r) => r.meta.name === 'sidebar.panellist') &&
  registered.some((r) => r.meta.name === 'main')

console.log('\n=== 结论 ===')
console.log('侧栏 + 主面板都注册:', okShape ? '✅ 通过' : '❌ 失败')
process.exit(okShape && errors.length === 0 ? 0 : 1)

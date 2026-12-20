/** 离线加载真实单文件工厂；不安装 React、不渲染 DOM、不连接宿主。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { setImmediate } from 'node:timers/promises'

const filename = fileURLToPath(new URL('../client.js', import.meta.url))
export const code = readFileSync(filename, 'utf8')

// 生产入口没有测试导出。只在测试内、工厂最终返回前取一次私有引用；
// 所有控制器仍在原来的闭包中执行，不拼接函数片段或重写业务逻辑。
const observed = code.replace(/return module\.exports(?=;?\s*},?\s*}\);?\s*$)/, `capture({
  t, getJson, post, extractUrl, qualityGroups, fpsValues, codecValues, pickVariant,
  buildSelection, selectionNotice, filterHistory, jobStats, visibleQualities,
  historyState, settingsState, queueState, sourceState, createTasks, bindDomain, createPanelControllers,
})
    return module.exports`)

export function loadClient({ observe = false, locale = true, fetch = () => { throw Error('Unexpected fetch') }, setTimeout, clearTimeout } = {}) {
  const registered = [], injected = []
  let mod, capturedLocale, helpers
  const ctx = {
    slots: {
      register(meta, comp) { registered.push({ meta, comp }); return () => {} },
      inject(name, fn) { injected.push(name); fn() },
    },
    locale: locale ? {
      register(ns, dicts) { capturedLocale = { ns, dicts }; return () => {} },
      bind: ns => key => capturedLocale?.ns === ns ? capturedLocale.dicts.zh[key] : key,
    } : { t: key => key },
    effect: fn => fn(),
  }
  const window = { __ModuleLoader__: { load(def) {
    mod = def.factory(name => {
      assert.equal(name, 'react')
      return { createElement() {} }
    })
    assert.equal(def.id, mod.name)
    mod.apply(ctx)
  } } }
  compileFunction(observe ? observed : code, ['window', 'fetch', 'setTimeout', 'clearTimeout', 'capture'], { filename })(
    window, fetch, setTimeout, clearTimeout, value => { helpers = value },
  )
  if (observe) assert.ok(helpers, '未能观测工厂返回值')
  return { registered, injected, mod, capturedLocale, helpers }
}

/** 保留各领域独立的状态快照，只替换 I/O、时钟和 React 的 setState。 */
export function fixture(initial = {}) {
  const calls = [], timers = new Map(), signature = { current: null }
  const { helpers } = loadClient({
    observe: true,
    fetch(url, options) {
      const prefix = '/api/video-lens'
      assert.ok(url.startsWith(prefix + '/'))
      const route = url.slice(prefix.length)
      const body = options ? JSON.parse(options.body) : undefined
      if (options) assert.equal(options.method, 'POST')
      return new Promise((resolve, reject) => calls.push({ route, body, resolve, reject }))
    },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn },
    clearTimeout(fn) { timers.delete(fn) },
  })
  const stores = {
    files: helpers.historyState(), settings: helpers.settingsState(),
    queue: helpers.queueState(), source: helpers.sourceState(),
  }
  const names = Object.keys(stores)
  const tasks = Object.fromEntries(names.map(name => [name, helpers.createTasks()]))
  function edit(changes) {
    for (const [key, value] of Object.entries(changes)) {
      const owners = names.filter(name => Object.hasOwn(stores[name], key))
      assert.equal(owners.length, 1, `字段 ${key} 应有唯一归属`)
      const [name] = owners
      stores[name] = { ...stores[name], [key]: value }
    }
  }
  edit(initial)
  function controllers() {
    const domains = {}
    for (const name of names) {
      domains[name] = helpers.bindDomain(stores[name], update => { stores[name] = update(stores[name]) }, tasks[name])
    }
    return helpers.createPanelControllers(domains, signature)
  }
  return {
    get state() { return Object.assign({}, ...Object.values(stores)) },
    get panel() { return controllers() },
    helpers,
    dispose() { for (const scope of Object.values(tasks)) scope.dispose() },
    at(route, index = -1) { return calls.filter(c => c.route === route).at(index) },
    async reply(route, value, index) {
      const call = this.at(route, index)
      assert.ok(call, `No request for ${route}`)
      assert.ok(!call.settled, `Already settled: ${route}`)
      call.settled = true
      if (value instanceof Error) call.reject(value)
      else call.resolve({ status: 200, json: async () => value })
      await setImmediate()
    },
    tick(ms) {
      const match = [...timers].filter(([, delay]) => delay === ms)
      assert.equal(match.length, 1, `Expected one timer at ${ms} ms`)
      const [[fn]] = match
      timers.delete(fn)
      fn()
    },
    edit, calls, timers, t: helpers.t,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { mod, registered, injected } = loadClient({ locale: false })
  assert.equal(mod.name, 'dsh-media-video-downloader-pro')
  assert.deepEqual(mod.inject, ['slots', 'locale'])
  assert.deepEqual(injected, ['sidebar.panellist', 'main'])
  assert.equal(registered.length, 2)
  for (const { meta, comp } of registered) {
    assert.equal(typeof comp, 'function')
    console.log('slot:', meta.name, meta.id || meta.key, meta.label?.() || '')
  }
  assert.deepEqual(registered.map(r => r.meta.name), injected)
  assert.equal(registered[0].meta.label(), '视频下载', '无 locale.bind 时回落到内置文案')
  console.log('侧栏 + 主面板都注册：通过')
}

/**
 * 前端源码守卫（离线，零依赖，不渲染 DOM）：
 *  - 侧栏 + 主面板注册（含 label）
 *  - ctx.locale.register/bind：zh/en 两套字典键完全一致，所有静态 t('key') 都存在
 *  - 样式约束：无硬编码颜色字面量、走 DSH 主题 token、含宽/窄断点与 reduced-motion
 *  - 关键 bug 修复回归点（视频模式始终带 audioId、取消态不渲染失败、成功文字对比度 token）
 *  - 可访问性关键语义存在（radiogroup/aria-live/aria-describedby/progressbar）
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const code = readFileSync(resolve(here, '..', 'client.js'), 'utf8')

let passed = 0
function ok(value, msg) {
  if (!value) throw new Error(msg)
  passed += 1
  console.log('  ✓ ' + msg)
}

console.log('=== client.js 源码守卫 ===')

// ---- 静态文本 / 样式约束 ----
const hexColors = code.match(/#[0-9a-fA-F]{3,8}\b/g) || []
ok(hexColors.length === 0, '无 hex 颜色字面量' + (hexColors.length ? '（发现 ' + hexColors.join(', ') + '）' : ''))
ok(!/\brgba?\s*\(|\bhsla?\s*\(/.test(code), '无 rgb()/rgba()/hsl()/hsla() 颜色字面量')
const tokenRefs = (code.match(/--dsw-alias-/g) || []).length
ok(tokenRefs >= 80, `使用 DSH alias 主题 token（${tokenRefs} 处引用）`)
for (const tok of [
  '--dsw-alias-state-business-primary', '--dsw-alias-button-info-fill', '--dsw-alias-card-fill',
  '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-bg-base',
  '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary', '--dsw-alias-state-error-primary',
  '--vlens-success-text', '--vlens-warn-text', '--vlens-error', '--vlens-link', '--vlens-primary-fill',
]) ok(code.includes(tok), '主题变量存在：' + tok)
for (const alias of ['state-business-primary', 'button-info-fill', 'card-fill', 'interactive-bg-hover', 'label-primary-foreground', 'label-on-color']) {
  ok(!code.includes(`var(--dsw-alias-${alias})`), `非标准别名须提供回退：${alias}`)
}
ok(code.includes('container:vlens / inline-size') && /@container vlens \(max-width:900px\)\s*\{\s*\.vlens-grid\.is-ready\s*\{ grid-template-columns:minmax\(0,1fr\)/.test(code), '按面板宽度而非整页视口切换单栏')
ok(/\.vlens-actionbar\s*\{\s*position:sticky;/.test(code) && code.includes('env(safe-area-inset-bottom)') && code.includes('scroll-padding:'), '贴底操作区避开安全区且键盘焦点可滚动到可见位置')
ok(code.includes("h('dialog'") && code.includes('modal.current.showModal()') && code.includes("'aria-haspopup': 'dialog'"), '原生无障碍预览，不用页面全局键盘事件')
ok(code.includes('prefers-reduced-motion'), '尊重 reduced-motion')
ok(code.includes("role: 'progressbar'") && code.includes("'aria-live'") && code.includes("'aria-describedby'"), '进度/播报/描述关联 ARIA')
ok(code.includes("role: 'radiogroup'") && code.includes("name: 'vlens-quality'"), '画质 chips 为原生 radiogroup/radio')
ok(code.includes('——超长标题') === false, '无占位文本残留')

// 关键行为静态回归点
ok(code.includes('if (mode === \'video\' && audios.length && p.audioId) pick.audioId = p.audioId'), '视频模式始终带选中的 audioId（不只在另存音轨时）')
ok(code.includes('var canceled = j.status === \'canceled\''), 'job 取消态独立分支标记')
ok(code.includes('var errText = canceled ? \'\' : (j.error || \'\')'), '取消态不渲染 job.error 文本')
ok(code.includes('!canceled && items.length > 3'), '取消态不渲染“查看 N 项明细”')
ok(code.includes('role: \'status\''), '已保存/成功标记具备 status 语义')
ok(code.includes('aria-live\': \'polite\''), 'job 状态始终 aria-live=polite')

// ---- VM 加载：注册、locale、文案 ----
const registered = []
const injected = []
let capturedLocale = null
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useRef: (v) => ({ current: v }),
}
const ctx = {
  slots: {
    register: (meta, comp) => { registered.push({ meta, comp }); return () => {} },
    inject: (name, fn) => { injected.push(name); fn() },
  },
  locale: {
    register: (ns, dicts) => { capturedLocale = { ns, dicts }; return () => {} },
    bind: (ns) => (key) => (capturedLocale && capturedLocale.ns === ns ? capturedLocale.dicts.zh[key] : key),
  },
  effect: (fn) => fn(),
}
const sandbox = {
  window: {
    __ModuleLoader__: {
      load: (def) => {
        const mod = def.factory((name) => {
          if (name === 'react') return React
          throw new Error('unknown module: ' + name)
        })
        mod.apply(ctx)
        sandbox.__mod = mod
      },
    },
  },
  console, fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
  encodeURIComponent, String, Object, Array, Math, Number, JSON,
}
vm.createContext(sandbox)
vm.runInContext(code, sandbox)
const mod = sandbox.__mod
ok(mod && mod.name === 'dsh-media-video-downloader-pro', '模块导出 name 正确')
ok(JSON.stringify(mod.inject) === JSON.stringify(['slots', 'locale']), 'inject 保持 [\'slots\', \'locale\']')
ok(injected.includes('sidebar.panellist') && injected.includes('main'), '注册了 sidebar.panellist 与 main')
const side = registered.find((r) => r.meta.name === 'sidebar.panellist')
const main = registered.find((r) => r.meta.name === 'main')
ok(side && side.meta.id === 'vlens' && side.meta.order === 31, '侧栏条目 id=vlens / order=31')
ok(typeof side.meta.label === 'function' && side.meta.label() === '视频下载', '侧栏 label = 视频下载')
ok(main && main.meta.key === 'vlens' && typeof main.comp === 'function', '主面板 key=vlens 且为组件函数')

ok(capturedLocale && capturedLocale.ns === 'dsh-media-video-downloader-pro', 'ctx.locale.register 收到命名空间')
ok(capturedLocale && capturedLocale.dicts && capturedLocale.dicts.zh && capturedLocale.dicts.en, 'ctx.locale.register 收到 zh/en 两套字典')
const zh = capturedLocale.dicts.zh
const en = capturedLocale.dicts.en
const zhKeys = Object.keys(zh).sort()
const enKeys = Object.keys(en).sort()
ok(zhKeys.length >= 120, `中文字典键数量正常（${zhKeys.length}）`)
ok(JSON.stringify(zhKeys) === JSON.stringify(enKeys), 'zh/en 字典键集合完全一致')
ok(zhKeys.every((k) => typeof zh[k] === 'string' && zh[k].length > 0 && typeof en[k] === 'string' && en[k].length > 0), 'zh/en 字典值均为非空字符串')
const used = new Set()
const re = /\bt\('([a-zA-Z][a-zA-Z0-9]*)'/g
let m
while ((m = re.exec(code))) used.add(m[1])
const missingZh = [...used].filter((k) => !(k in zh))
const missingEn = [...used].filter((k) => !(k in en))
ok(missingZh.length === 0, '所有静态 t(key) 都在 zh 字典中' + (missingZh.length ? '：缺少 ' + missingZh.join(', ') : ''))
ok(missingEn.length === 0, '所有静态 t(key) 都在 en 字典中' + (missingEn.length ? '：缺少 ' + missingEn.join(', ') : ''))
ok(zh.title === '视频下载' && en.title === 'Video Download', '主标题/侧栏：视频下载 / Video Download')
ok(zh.download === '开始下载', '主按钮文案保持「开始下载」')
ok(zh.stepPick === '选择素材' && code.includes('vlens-qgrid') && code.includes('vlens-seg'), '权重同上一版本：步骤「选择素材」+ 顶部下载方式段控件 + 画质卡片网格')
ok(code.indexOf("key: 'mode'") > 0 && code.indexOf("key: 'video'") > code.indexOf("key: 'mode'"), '下载方式块位于画质块之前（上一版权重：下载方式 → 画质）')
ok(code.includes("if (hasAttachments) modes.push('none')") && code.includes("if (supportsAudio) modes.push('audio')"), '仅音频 / 不下载视频按来源能力渐进出现')
ok(code.includes('if (sel.modes.length > 1)') && code.includes('else if (sel.pureAudio)'), '顶部下载方式按模式数量出现；纯音频源只显示说明')
ok(!code.includes('vlens-modebar') && !code.includes('vlens-picker-foot') && !code.includes('otherWays'), '无遗留的模式横幅 / 底部入口代码与文案')
ok(code.includes('stepPickImages') && code.includes('stepPickAudio') && code.includes('stepPickExtras'), '步骤标题随内容动态变化（图文 / 音频 / 附加素材）')
ok(code.includes('vlens-history-save') && code.includes('saveHistoryDir') && code.includes("post('/settings'"), '已下载卡片内联修改保存路径（复用 /settings，不跳设置页）')
ok(code.includes('onClick: function () { saveHistoryDir() }') && !code.includes('onClick: saveHistoryDir'), '点击保存时不将点击事件绑定成目录参数')
ok(code.includes("post('/folder-picker'") && code.includes('pickSaveDir') && code.includes('saveDirPicking'), '「更改」优先调用系统文件夹选择器；取消不报错、失败回退手动输入')
ok(code.includes('function extractUrl(text)') && code.includes('onPaste:') && code.includes('noUrlInText'), '分享文案粘贴：自动提取链接，无链接给出明确错误')
try {
  const a = code.indexOf('function extractUrl(text)')
  const b = code.indexOf('function dirOf(rel)', a)
  const extractUrl = new Function(code.slice(a, b) + '; return extractUrl')()
  ok(
    extractUrl('7.85 复制打开抖音，看看【作品】标题 https://v.douyin.com/abc123/ 复制此链接') === 'https://v.douyin.com/abc123/'
    && extractUrl('看这个 v.douyin.com/xyz987/ 好看') === 'https://v.douyin.com/xyz987/'
    && extractUrl('8.74 05/21 nDh:/ n@q.eb :9pm 没有链接的口令') === ''
    && extractUrl('https://youtu.be/dQw4w9WgXcQ,') === 'https://youtu.be/dQw4w9WgXcQ',
    'extractUrl 能从分享文案/缺省协议中提取链接并拒绝无链接文本',
  )
} catch (e) {
  ok(false, 'extractUrl 可独立测试：' + e.message)
}

ok(code.includes('function qualityGroups(videos)') && code.includes('function pickVariant(variants, fps, codec)')
  && code.includes('advancedOptions') && code.includes("id: 'vlens-fps'") && code.includes("id: 'vlens-codec'"),
  '高级选项：按 group 分组主卡 + 帧率/编码下拉 + 自动（推荐）默认')

try {
  const a = code.indexOf('    function qualityGroups(videos) {')
  const b = code.indexOf('    function jobStats(job) {', a)
  const fakeT = (k) => k
  const helpers = new Function('t', code.slice(a, b) + '; return { qualityGroups, fpsValues, codecValues, pickVariant, buildSelection }')(fakeT)
  const mock = {
    source: 'bilibili',
    hasAudio: false,
    assets: {
      videos: [
        { id: 'b1080-avc-60', qn: 80, group: 'b:80', groupLabel: '1080P 高清', height: 1080, fps: 60, codec: 'AVC' },
        { id: 'b1080-avc-30', qn: 80, group: 'b:80', groupLabel: '1080P 高清', height: 1080, fps: 30, codec: 'AVC' },
        { id: 'b1080-hevc-30', qn: 80, group: 'b:80', groupLabel: '1080P 高清', height: 1080, fps: 30, codec: 'HEVC' },
        { id: 'b720-avc-30', qn: 64, group: 'b:64', groupLabel: '720P 高清', height: 720, fps: 30, codec: 'AVC' },
      ],
      audios: [], covers: [], images: [],
    },
  }
  const g = helpers.qualityGroups(mock.assets.videos)
  ok(g.length === 2 && g[0].key === 'b:80' && g[0].label === '1080P 高清' && g[0].variants.length === 3
    && helpers.fpsValues(g[0].variants).join(',') === '60,30' && helpers.codecValues(g[0].variants).join(',') === 'AVC,HEVC',
    'qualityGroups 分组/顺序正确，fps/codec 选项从组内变体去重得出')

  const auto = helpers.buildSelection(mock, { mode: 'video', group: 'b:80', fps: 'auto', codec: 'auto' })
  ok(auto.pick.videoId === 'b1080-avc-60' && auto.pick.videoQn === 80
    && auto.groups.length === 2 && auto.fpsOptions.join(',') === '60,30'
    && auto.codecOptions.join(',') === 'AVC,HEVC'
    && auto.summary.join(' ').includes('1080P 高清') && auto.summary.join(' ').includes('60fps') && auto.summary.join(' ').includes('AVC'),
    'buildSelection：默认自动选组内推荐项，提交 videoId/videoQn 与带 fps/codec 的摘要')

  const fps30 = helpers.buildSelection(mock, { mode: 'video', group: 'b:80', fps: '30', codec: 'auto' })
  const hevc = helpers.buildSelection(mock, { mode: 'video', group: 'b:80', fps: '30', codec: 'HEVC' })
  const g720 = helpers.buildSelection(mock, { mode: 'video', group: 'b:64', fps: '60', codec: 'auto' })
  ok(fps30.pick.videoId === 'b1080-avc-30' && hevc.pick.videoId === 'b1080-hevc-30'
    && g720.pick.videoId === 'b720-avc-30' && g720.selectedGroup.key === 'b:64',
    'buildSelection：fps/codec 精确筛选；切换分辨率后选到该组候选；不匹配自动回退')
} catch (e) {
  ok(false, 'buildSelection 可独立测试：' + e.message)
}

console.log(`\n=== 结论：通过 ${passed} 项 ===`)

import assert from 'node:assert/strict'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import { code, fixture } from './client-harness.mjs'

// Exercise the real history element handlers, without a DOM, clipboard or host.
function historyUI(f) {
  let render
  const window = { __ModuleLoader__: { load(def) {
    def.factory(() => ({ createElement(type, props, ...children) { return { type, props, children } } }))
  } } }
  compileFunction(code.replace('function renderHistory(files)', 'capture(renderHistory); function renderHistory(files)'),
    ['window', 'capture'])(window, fn => { render = fn })
  function nodes(type) {
    const found = []
    function walk(node) {
      if (Array.isArray(node)) return node.forEach(walk)
      if (node?.type === type) found.push(node)
      node?.children?.forEach(walk)
    }
    walk(render(f.panel.files))
    return found
  }
  function button(text) { return nodes('button').find(b => b.children.includes(text)) }
  function checkbox(value) { return nodes('input').find(n => n.props.type === 'checkbox' && n.props.value === value) }
  const dialog = { open: false, showModal() { this.open = true }, close() { this.open = false },
    closest(selector) {
      if (selector === 'dialog') return this
      assert.equal(selector, 'section')
      return { querySelector: query => {
        assert.equal(query, '.vlens-history-views [aria-pressed="true"]')
        return { focus: () => { this.focusReturned = true } }
      } }
    } }
  return {
    button, nodes, checkbox, dialog,
    infer(name = missing.name) {
      const row = nodes('button').find(b => b.props['aria-label'] === '恢复 · ' + name)
      assert.ok(row && !row.props.disabled)
      row.props.onClick()
    },
    choose(value) {
      const option = checkbox(value)
      assert.ok(option && !option.props.disabled, value)
      option.props.onChange({ target: { checked: !option.props.checked } })
    },
    click(text) {
      const b = button(text)
      assert.ok(b && !b.props.disabled, text)
      b.props.onClick({ currentTarget: dialog })
      nodes('dialog')[0]?.props.ref(dialog)
    },
    field(key) { return nodes('input').find(n => n.props['aria-label'] === f.t(key)) },
    type(value, key = 'legacyName') { this.field(key).props.onChange({ target: { value } }) },
  }
}

const path = '/folder/example.mp4'
const sourceUrl = 'https://www.douyin.com/video/7123456789012345678'
const missing = { path, name: 'example.mp4', recordId: 'r1', rowId: 'row-1', missing: true, sourceUrl }
const history = '/history?limit=200'
const local = history + '&view=local'
const records = initial => fixture({ historyView: 'downloads', ...initial })

test('previously retained sources are reachable without resurrecting deleted downloads', async () => {
  const f = records({ history: [] }), ui = historyUI(f)
  assert.equal(ui.button('查看旧版单独保留的来源'), undefined)
  f.panel.files.loadHistory()
  await f.reply(history, {ok:true,items:[],hasRetained:true})
  ui.click('查看旧版单独保留的来源')
  await f.reply(history+'&view=retained',{ok:true,items:[{...missing,hidden:true}],hasRetained:true})
  ui.infer()
  assert.ok(ui.button('确认重新获取'))
  ui.click('返回下载记录')
  await f.reply(history,{ok:true,items:[],hasRetained:true},1)
  assert.equal(ui.button('恢复'),undefined)
})

test('old name/ID is a suggestion only; parser is filled explicitly and stale choices are cleared', async () => {
  const f = records({ info: { title: 'old' }, url: 'old', historyLoaded: true })
  const ui = historyUI(f)
  ui.click('来源推断')
  const text = 'example [7123456789012345678].mp4'
  ui.type(text)
  ui.click('生成候选')
  assert.deepEqual(f.at('/recover').body, { action: 'legacy', text })
  await f.reply('/recover', { ok: true, url: sourceUrl })
  assert.equal(f.state.url, 'old')
  ui.click('填入解析栏')
  assert.equal(f.state.url, sourceUrl)
  assert.equal(f.state.info, null)
  assert.equal(f.calls.length, 1)
  ui.type('different')
  assert.equal(ui.button('填入解析栏'), undefined)
})

test('missing entry retries through the same recovery route and uses the existing queue', async () => {
  const f = records({ history: [missing] })
  const ui = historyUI(f)
  assert.equal(ui.button(f.t('open')), undefined)
  assert.equal(ui.button('确认重新获取'), undefined)
  ui.infer()
  assert.ok(ui.nodes('span').some(n => n.children.includes('已保存来源')))
  ui.click('取消')
  assert.equal(ui.button('确认重新获取'), undefined)
  ui.infer()
  assert.equal(f.calls.length, 0)
  ui.click('确认重新获取')
  assert.equal(ui.button('确认重新获取').props.disabled, true)
  f.panel.files.recover('fetch')
  assert.equal(f.calls.length, 1)
  await f.reply('/recover', { ok: false, message: 'unavailable' })
  assert.equal(f.state.recovery.error, 'unavailable')
  ui.click('确认重新获取')
  await f.reply('/recover', { ok: true, job: { id: 'one' } })
  assert.equal(f.state.activity, 'queue')
  await f.reply('/jobs', { ok: true, jobs: [{ id: 'one', status: 'error' }] })
  f.panel.queue.runJobAction('one', 'retry')
  assert.equal(f.calls.at(-1).route, '/recover')
  assert.deepEqual(f.calls.at(-1).body, { action: 'fetch', id: 'r1' })
  assert.equal(f.at('/download'), undefined)
})

test('relink preserves failed draft; records removal is cancelable and sends only the selected target and row token', async () => {
  const f = records({ history: [missing] })
  const ui = historyUI(f)
  ui.infer()
  ui.click('重新关联')
  ui.type(path, 'linkPath')
  ui.click('校验并关联')
  assert.deepEqual(f.at('/recover').body, { action: 'relink', id: 'r1', path })
  await f.reply('/recover', { ok: false, message: 'mismatch' })
  assert.equal(f.state.recovery.value, path)
  ui.click('校验并关联')
  await f.reply('/recover', { ok: true })
  await f.reply(history, { ok: true, items: [{ ...missing, missing: false }] })
  ui.infer()
  assert.equal(ui.button('确认重新获取'), undefined)
  ui.click('删除')
  assert.equal(ui.dialog.open, true)
  assert.equal(ui.nodes('p').some(p => p.children.includes(path)), true)
  assert.equal(ui.button('确认删除').props.disabled, true)
  for (const target of ['records', 'file']) assert.equal(ui.checkbox(target).props.checked, false)
  ui.choose('file')
  ui.click(f.t('cancel'))
  assert.equal(ui.dialog.open, false)
  ui.click('删除')
  assert.equal(ui.button('确认删除').props.disabled, true)
  ui.choose('records')
  assert.equal(f.calls.length, 3)
  ui.click('确认删除')
  assert.deepEqual(f.at('/recover').body, { action: 'remove', target: 'records', rowId: 'row-1', confirm: true })
  await f.reply('/recover', { ok: true })
  assert.equal(ui.dialog.open, false)
  await f.reply(history, { ok: true, items: [] })
  assert.equal(ui.button('恢复'), undefined)
  assert.equal(f.calls.length, 5)
})

test('file removal is opt-in, guarded against duplicate clicks and retryable without dropping the error', async () => {
  const f = fixture({ history: [{ path, name: missing.name, rowId: 'file-only', unrecorded: true }] })
  const ui = historyUI(f)
  ui.click('删除')
  assert.equal(ui.checkbox('records').props.disabled, true)
  assert.ok(ui.nodes('small').some(n => n.children.includes(f.t('noRecord'))))
  assert.equal(ui.checkbox('file').props.disabled, false)
  f.panel.files.confirmRemoval()
  assert.equal(f.calls.length, 0)
  ui.choose('file')
  ui.click('确认删除')
  f.panel.files.confirmRemoval()
  assert.equal(f.calls.length, 1)
  assert.equal(ui.button('确认删除').props.disabled, true)
  assert.deepEqual(f.calls[0].body, { action: 'remove', target: 'file', rowId: 'file-only', confirm: true })
  await f.reply('/recover', { ok: false, message: 'busy' })
  assert.ok(ui.nodes('p').some(n => n.props.role === 'alert' && n.children.includes('busy')))
  assert.equal(ui.checkbox('file').props.checked, true)
  ui.click('确认删除')
  await f.reply('/recover', { ok: true })
  await f.reply(local, { ok: true, items: [] })
  ui.click('下载记录')
  await f.reply(history, { ok: true, items: [{ path, name: missing.name, rowId: 'entry', missing: true, downloadOnly: true }] })
  assert.equal(ui.dialog.focusReturned, true)
  ui.infer()
  assert.equal(ui.field('legacyName').props.value, missing.name)
  assert.equal(ui.button('填入解析栏'), undefined)
  ui.type('[7123456789012345678]')
  ui.click('生成候选')
  assert.deepEqual(f.at('/recover').body, { action: 'legacy', text: '[7123456789012345678]' })
  await f.reply('/recover', { ok: true, url: sourceUrl })
  assert.equal(ui.button('确认重新获取'), undefined)
  ui.click('填入解析栏')
  assert.equal(f.state.url, sourceUrl)
  ui.click('删除')
  assert.equal(ui.checkbox('file').props.disabled, true)
  ui.choose('records')
  ui.click('确认删除')
  assert.deepEqual(f.at('/recover').body, { action: 'remove', target: 'records', rowId: 'entry', confirm: true })
})

test('local view and records are separate; stale poll callbacks refresh the current view', async () => {
  const f = fixture({ historyLoaded: true })
  const ui = historyUI(f)
  const refresh = f.panel.files.loadHistory
  refresh()
  await f.reply(local, { ok: true, items: [missing, { ...missing, missing: false, recordId: 'existing' }] })
  assert.equal(ui.button('本机下载').props['aria-pressed'], true)
  assert.equal(ui.button('恢复'), undefined)
  assert.equal(ui.button('来源推断'), undefined)
  assert.equal(ui.nodes('button').filter(n => n.children.includes('删除')).length, 1)
  assert.ok(ui.nodes('button').some(n => n.props.title === f.t('open')))
  ui.click('下载记录')
  await f.reply(history, { ok: true, items: [missing, { ...missing, missing: false, recordId: 'existing' }], more: true })
  assert.equal(ui.button('下载记录').props['aria-pressed'], true)
  assert.ok(!ui.nodes('button').some(n => n.props.title === f.t('open')))
  ui.click('加载更早的记录')
  await f.reply(history + '&offset=2', { ok: true, items: [] })
  ui.click('删除')
  assert.equal(ui.checkbox('records').props.disabled, false)
  assert.equal(ui.checkbox('file').props.disabled, true)
  ui.nodes('dialog')[0].props.onCancel({ currentTarget: ui.dialog })
  assert.equal(f.state.removal, null)
  ui.infer()
  assert.ok(ui.button('确认重新获取'))
  refresh()
  assert.equal(f.calls.at(-1).route, history)
  ui.click('本机下载')
  await f.reply(local, { ok: true, items: [] })
  await f.reply(history, { ok: true, items: [missing] })
  assert.equal(f.state.history.length, 0)
  assert.equal(f.state.activity, 'history')
  assert.equal(ui.button('本机下载').props['aria-pressed'], true)
})

test('pagination keeps records and local files with the same path; directory switch ignores late responses', async () => {
  const f = records()
  f.panel.files.loadHistory()
  await f.reply(history, { ok: true, items: [missing], more: true, downloadDir: '/folder' })
  historyUI(f).click('加载更早的记录')
  await f.reply(history + '&offset=1', { ok: true, items: [{ path, name: missing.name, rowId: 'local' },
    { path, name: missing.name, rowId: 'orphan', missing: true, downloadOnly: true }], downloadDir: '/folder' })
  assert.equal(f.state.history.length, 3)
  f.panel.files.showRecovery('r1')
  f.panel.files.recover('fetch')
  f.panel.files.reloadDirectory()
  await f.reply('/recover', { ok: false, message: 'stale' })
  assert.deepEqual(f.state.recovery, {})
})

test('download-only candidate survives token rotation; only explicit confirmation probes, selection is separate', async () => {
  const f = records({ url: 'https://example.test/unrelated' })
  const ui = historyUI(f)
  const row = { path, name: missing.name, downloadOnly: true, downloadId: 'stable', rowId: 'temporary', missing: true, legacyUrl: sourceUrl }
  f.panel.files.loadHistory()
  await f.reply(history, { ok: true, items: [row], warning: 'incomplete', more: true })
  assert.ok(ui.nodes('div').some(n => n.props?.role === 'alert' && n.children.includes('incomplete')))
  ui.infer()
  assert.equal(f.state.recovery.key, 'stable')
  assert.ok(ui.nodes('span').some(n => n.children.includes('根据记录推断·待核对')))
  assert.equal(ui.button('确认重新获取'), undefined)
  assert.equal(ui.button('重新关联'), undefined)
  f.panel.files.recover('fetch')
  ui.click('取消')
  assert.equal(f.calls.length, 1)
  ui.infer()
  ui.click('加载更早的记录')
  await f.reply(history + '&offset=1', { ok: true, items: [{ ...row, rowId: 'rotated' }] })
  assert.equal(f.state.history.length, 1)
  assert.equal(f.state.historyWarning, 'incomplete')
  assert.equal(f.calls.length, 2)
  ui.click('确认解析并选档')
  assert.deepEqual(f.at('/probe').body, { url: sourceUrl })
  await f.reply('/probe', { ok: true, info: { ref: 'current', source: 'douyin', assets: {
    videos: [{ id: 'v', qn: 80 }], audios: [{ id: 'a' }, { id: 'b' }],
  } } })
  assert.equal(f.at('/download'), undefined)
  assert.equal(f.at('/recover'), undefined)
  f.panel.source.setPick({ audioId: 'b' })
  f.panel.source.doDownload()
  assert.deepEqual(f.at('/download').body, { url: sourceUrl, info: { ref: 'current' }, pick: { audioId: 'b', videoId: 'v', videoQn: 80 } })
})

test('ordinary file without a candidate has a manual fallback; empty history still displays the warning', async () => {
  const f = records({ history: [{ path, name: missing.name, rowId: 'local' }] })
  const ui = historyUI(f)
  ui.infer()
  assert.equal(ui.field('legacyName').props.value, missing.name)
  assert.equal(ui.button('确认解析并选档'), undefined)
  assert.equal(f.calls.length, 0)
  ui.click('取消')
  f.panel.files.loadHistory()
  await f.reply(history, { ok: true, items: [], warning: 'check permissions' })
  assert.ok(ui.nodes('div').some(n => n.props?.role === 'alert' && n.children.includes('check permissions')))
  f.panel.files.loadHistory()
  await f.reply(history, { ok: true, items: [] })
  assert.equal(f.state.historyWarning, '')
})

test('both views submit both exactly once; failure refreshes the view and prevents blind retries', async () => {
  for (const view of ['local', 'downloads']) {
    const f = fixture({ historyView: view, history: [{ ...missing, missing: false }] })
    const ui = historyUI(f)
    ui.click('删除')
    assert.equal(ui.nodes('input').filter(n => n.props.type === 'checkbox').length, 2)
    ui.choose('file')
    ui.choose('records')
    assert.equal(ui.checkbox('file').props.checked, true)
    assert.equal(ui.checkbox('records').props.checked, true)
    ui.choose('records')
    ui.choose('file')
    assert.equal(ui.button('确认删除').props.disabled, true)
    ui.choose('records')
    ui.choose('file')
    ui.click('确认删除')
    assert.equal(f.calls.length, 1)
    assert.deepEqual(f.calls[0].body, { action: 'remove', target: 'both', rowId: missing.rowId, confirm: true })
    await f.reply('/recover', { ok: false, message: 'partial result' })
    await f.reply(view === 'local' ? local : history, { ok: true, items: [missing] })
    assert.ok(ui.nodes('p').some(n => n.props.role === 'alert' && n.children.includes('partial result')))
    assert.equal(ui.button('确认删除').props.disabled, true)
    ui.click('取消')
    assert.equal(ui.dialog.open, false)
    assert.equal(f.calls.length, 2)
  }
})

test('unsafe items disable both options and cannot submit', () => {
  const f = fixture({ history: [{ ...missing, missing: false, unsafe: true }] })
  const ui = historyUI(f)
  ui.click('删除')
  assert.equal(ui.checkbox('file').props.disabled, true)
  assert.equal(ui.checkbox('records').props.disabled, true)
  assert.equal(ui.button('确认删除').props.disabled, true)
  assert.equal(f.calls.length, 0)
})

test('search keeps title punctuation and hashtags in both URLs, not as fragments', () => {
  for (const title of ['故事if线：假如相遇提前（第二集） #动画 #角色甲 #角色乙', '【第二集】[番外] #4K #HDR #话题_一＃话题二', '系列'.repeat(40) + ' #末尾标签']) {
    const name = title + '[7123456789012345678] [1080P 原画 · 393.3 MB 30fps H.264].mp4'
    const f = records({history:[{path,name,downloadOnly:true,downloadId:'entry'}]})
    const ui = historyUI(f)
    ui.infer(name)
    ui.click(f.t('useTitle'))
    assert.equal(ui.field('titleKeywords').props.value,title)
    const urls = ui.nodes('a').map(n=>new URL(n.props.href))
    assert.equal(urls.length,2)
    assert.ok(urls.every(url=>!url.hash && url.href.includes('%23')))
    assert.equal(decodeURIComponent(urls[0].pathname.slice('/search/'.length)),title)
    assert.equal(urls[1].searchParams.get('keyword'),title)
    assert.equal(f.calls.length,0)
  }
})

test('only a download suffix consumes a collision number or split-track extension', () => {
  const title = '第二集 #剧情 ＃系列 #4K (2)'
  for (const suffix of ['', ' [7123456789012345678] [原画] (1)', ' [7123456789012345678] [1080P 原画] (2)',
    ' [BV1ab23cd456_P2] [1080P] (8).video', ' [av123_P1] [192kbps] (fa12bc09).audio', ' [av123].video']) {
    const name = title + suffix + (suffix.endsWith('.audio') ? '.m4a' : '.mp4')
    const f = records({ history: [{ path, name, downloadOnly: true, downloadId: 'entry' }] })
    const ui = historyUI(f)
    ui.infer(name)
    ui.click(f.t('useTitle'))
    assert.equal(ui.field('titleKeywords').props.value, title)
    const links = ui.nodes('a').map(n => new URL(n.props.href))
    assert.equal(decodeURIComponent(links[0].pathname.slice('/search/'.length)), title)
    assert.equal(links[1].searchParams.get('keyword'), title)
    assert.equal(f.calls.length, 0)
  }
})

test('title search is local by default and offers only fixed HTTPS destinations with edited keywords', () => {
  const name = '小猫 演示 [7123456789012345678] 1080p60 HEVC.mp4'
  const f = records({ history: [{ path, name, downloadOnly: true, downloadId: 'entry' }] })
  const ui = historyUI(f)
  ui.infer(name)
  assert.equal(ui.field('titleKeywords').props.value, '')
  assert.equal(ui.nodes('a').length, 0)
  ui.click('用标题搜索')
  assert.equal(ui.field('titleKeywords').props.value, '小猫 演示')
  for (const text of [path, 'C:\\folder\\example.mp4', 'https://example.test', 'cookie=mock', 'Bearer sample']) {
    ui.type(text, 'titleKeywords')
    assert.equal(ui.nodes('a').length, 0)
  }
  ui.type('小猫 #练习', 'titleKeywords')
  const links = ui.nodes('a').map(n => n.props)
  const query = encodeURIComponent('小猫 #练习')
  assert.deepEqual(links.map(n => n.href), ['https://www.douyin.com/search/' + query, 'https://search.bilibili.com/all?keyword=' + query])
  assert.ok(links.every(n => n.target === '_blank' && n.rel === 'noopener noreferrer' && n.referrerPolicy === 'no-referrer'))
  assert.equal(f.calls.length, 0)
})

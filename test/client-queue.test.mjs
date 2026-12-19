// 执行面板的选择和请求处理函数；只替换网络、计时器与状态存储，不加载 React 或渲染 DOM。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { compileFunction } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
function section(from, to) {
  const a = source.indexOf(from), b = source.indexOf(to, a)
  assert.ok(a >= 0 && b > a, `Missing client section: ${from}`)
  return source.slice(a, b)
}

const bind = compileFunction([
  section('    function qualityGroups(', '    var CSS ='),
  section('      var settingsBusy =', '      useEffect(function ()'),
  section('      function submittedJob(', '      function toggleJob('),
  section('      function openSaveDirEditor(', '      function logoutBili('),
  'return { loadJobs, loadHistory, loadSettings, saveSetting, saveHistoryDir, pickSaveDir,',
  '  doDownload, submittedJob, runJobAction, jobStats, visibleQualities, startQr, filterHistory, buildSelection, selectionNotice }',
].join('\n'), ['s', 'set', 'alive', 'timers', 'jobsSig', 'requests', 'submitting', 'post', 'getJson', 't', 'setTimeout', 'clearTimeout'])

function fixture(initial = {}) {
  let state = { jobs: [], jobExpand: {}, jobActions: new Map(), retryPayloads: new Map(), ...initial }
  const ref = current => ({ current })
  const calls = [], timers = new Map(), alive = ref(true)
  function request(route, body) {
    return new Promise((resolve, reject) => calls.push({ route, body, resolve, reject }))
  }
  const deps = [update => { state = update(state) }, alive, ref({ jobs: null }), ref(null), ref({}), ref(new Set()),
    request, request, key => key, (fn, ms) => { timers.set(fn, ms); return fn }, fn => timers.delete(fn)]
  return {
    get state() { return state },
    edit(changes) { state = { ...state, ...changes } },
    // 每次调用绑定当时的输入快照，异步回调仍持有旧值，以覆盖跨请求竞态。
    get actions() { return bind(state, ...deps) },
    at(route, index = -1) { return calls.filter(c => c.route === route).at(index) },
    async reply(route, value, index) {
      const call = this.at(route, index)
      assert.ok(call, `No request for ${route}`)
      if (value instanceof Error) call.reject(value)
      else call.resolve(value)
      await setImmediate()
    },
    calls, timers, alive,
  }
}

const history = '/history?limit=200'
const job = (id, status) => ({ id, status })
const queue = (...jobs) => ({ ok: true, jobs })

test('界面使用真实音轨能力；不可合流、不可转码时拦截提交，但允许独立图片及分轨保存', () => {
  const info = { canExtractAudio: false, source: 'ytdlp', assets: {
    videos: [{id:'v', group:'hd', height:720, merge:true}], covers: [{id:'c'}] } }
  const f = fixture({ info, status: {ffmpeg:{ ready:false }}, pick:{ mode:'video' } })
  const { buildSelection, selectionNotice, doDownload } = f.actions
  const selection = buildSelection(info, f.state.pick)
  assert.deepEqual(selection.modes, ['video','none'])
  assert.equal(selectionNotice(selection, 'bilibili', f.state.status).key, 'splitTracks')
  doDownload()
  assert.equal(f.state.submitErr, 'needMux')
  f.edit({ info:{...info, canExtractAudio:true}, pick:{ mode:'audio' } })
  f.actions.doDownload()
  assert.equal(f.state.submitErr, 'needMp3')
  assert.equal(f.calls.length, 0)
  f.edit({ pick:{ mode:'none', coverIds:['c'] } })
  f.actions.doDownload()
  assert.deepEqual(f.at('/download').body.pick, {cover:true,coverIds:['c']})
})

test('本地筛选不改历史，未知总量也能报告已收字节', () => {
  const { filterHistory, jobStats } = fixture().actions
  const a = [{ name:'岛屿.MP4' },{name:'晨雾.jpg'}]
  assert.deepEqual(filterHistory(a,' mp4 '), [a[0]])
  assert.deepEqual(filterHistory(a,'雾'), [a[1]])
  assert.equal(filterHistory(a,'').length, 2)
  const stats = jobStats({status:'running', items:[{status:'working',parts:[{received:123}]}]})
  assert.equal(stats.pct, null)
  assert.equal(stats.bytes, 123)
})

test('二维码串行轮询，刷新后忽略旧回复，过期或连续失败停止', async () => {
  const f = fixture()
  function tick() {
    const fn = f.timers.keys().next().value
    assert.equal(f.timers.size, 1)
    f.timers.delete(fn)
    fn()
    assert.equal(f.timers.size, 0)
  }
  f.actions.startQr()
  await f.reply('/qr/start', { ok: true, key: 'first' })
  tick()
  f.actions.startQr()
  await f.reply('/qr/start', { ok: true, key: 'second' })
  await f.reply('/qr/poll', { ok: true, state: 'ok' })
  assert.equal(f.state.qr.key, 'second')
  tick()
  await f.reply('/qr/poll', { ok: true, state: 'expired' })
  assert.equal(f.state.qrState, 'expired')
  assert.equal(f.timers.size, 0)
  f.actions.startQr()
  await f.reply('/qr/start', { ok: true, key: 'third' })
  for (let i = 0; i < 3; i++) { tick(); await f.reply('/qr/poll', new Error('offline')) }
  assert.equal(f.state.qrState, 'error')
  assert.equal(f.timers.size, 0)
})

test('目录选择器失败后点击和回车提交相同路径，取消不保存', async () => {
  for (const event of [{ type: 'click' }, undefined]) {
    const f = fixture()
    f.actions.pickSaveDir()
    await f.reply('/folder-picker', { ok: false, message: 'manual' })
    assert.equal(f.state.saveDirEditing, true)
    f.edit({ saveDirDraft: '  /chosen folder  ' })
    f.actions.saveHistoryDir(event)
    assert.deepEqual(f.at('/settings').body, { downloadDir: '/chosen folder' })
    await f.reply('/settings', { ok: false, message: 'unavailable' })
    assert.equal(f.state.saveDirErr, 'unavailable')
    assert.equal(f.state.saveDirDraft, '/chosen folder')
    assert.equal(f.state.saveDirSaving, false)
  }
  const f = fixture()
  f.actions.pickSaveDir()
  await f.reply('/folder-picker', { ok: true, canceled: true })
  assert.equal(f.at('/settings'), undefined)
  f.actions.pickSaveDir()
  await f.reply('/folder-picker', { ok: true, path: '/picked' })
  assert.equal(f.at('/settings').body.downloadDir, '/picked')
})

test('保存切换目录：旧配置/历史晚到不回滚，保留其他草稿和请求期间的新输入', async () => {
  const f = fixture({ settings: { downloadDir: '/old', proxy: '' }, dirDraft: '/next', proxyDraft: 'unsaved', history: ['old'] })
  f.actions.loadSettings()
  f.actions.loadHistory()
  f.actions.saveSetting('downloadDir', { downloadDir: '/next' })
  f.actions.saveSetting('proxy', { proxy: 'unsaved' })
  assert.equal(f.calls.filter(c => c.body).length, 1)
  f.edit({ dirDraft: '/new-draft' })
  await f.reply('/settings', { ok: true, settings: { downloadDir: '/next', proxy: '' } })
  assert.deepEqual(f.state.history, [])
  await f.reply(history, { ok: true, items: ['new'] })
  await f.reply(history, { ok: true, items: ['old'] }, 0)
  await f.reply('/settings', { ok: true, settings: { downloadDir: '/old' } }, 0)
  assert.deepEqual(f.state.history, ['new'])
  assert.equal(f.state.settings.downloadDir, '/next')
  assert.equal(f.state.dirDraft, '/new-draft')
  assert.equal(f.state.proxyDraft, 'unsaved')
  assert.equal(f.state.settingsSaved, '')
  f.actions.saveSetting('proxy', { proxy: 'unsaved' })
  f.edit({ proxyDraft: '' })
  await f.reply('/settings', { ok: true, settings: { downloadDir: '/next', proxy: 'unsaved' } })
  assert.equal(f.state.proxyDraft, '', '提交后改回旧值也属于用户后续编辑')
  assert.equal(f.state.settingsSaved, '')
})

test('空闲轮询立即让位给活动任务；旧成功、旧失败和卸载后的响应均不可覆盖', async () => {
  const f = fixture()
  f.actions.loadJobs()
  await f.reply('/jobs', queue())
  assert.deepEqual([...f.timers.values()], [15000])
  assert.equal(f.at(history), undefined)
  f.actions.loadJobs(); f.actions.loadJobs(); f.actions.loadJobs()
  await f.reply('/jobs', queue(job('a', 'running')))
  await f.reply('/jobs', queue(), 1)
  await f.reply('/jobs', new Error('stale'), 2)
  assert.equal(f.state.jobs[0].status, 'running')
  assert.equal(f.state.jobsErr, '')
  assert.deepEqual([...f.timers.values()], [1200])
  f.actions.loadJobs()
  await f.reply('/jobs', queue(job('a', 'done')))
  assert.deepEqual([...f.timers.values()], [15000])
  assert.equal(f.calls.filter(c => c.route === history).length, 2)
  f.actions.loadJobs()
  f.alive.current = false
  await f.reply('/jobs', queue())
  assert.equal(f.state.jobs[0].status, 'done')
  assert.equal(f.timers.size, 0)
})

test('并发取消独立反馈；接受中止请求不代表任务已停止，终态才解锁', async () => {
  const f = fixture()
  const first = f.actions
  first.runJobAction('a', 'cancel'); first.runJobAction('a', 'cancel')
  f.actions.runJobAction('b', 'cancel')
  assert.deepEqual(f.calls.map(c => c.body.id), ['a', 'b'])
  await f.reply('/cancel', { ok: false, message: 'rejected' }, 1)
  await f.reply('/cancel', { ok: true }, 0)
  await f.reply('/jobs', queue(job('a', 'running'), job('b', 'running')))
  assert.equal(f.state.jobActions.get('a').busy, 'cancel')
  assert.match(f.state.jobActions.get('b').error, /rejected/)
  f.actions.loadJobs()
  await f.reply('/jobs', queue(job('a', 'canceled'), job('b', 'running')))
  assert.equal(f.state.jobActions.has('a'), false)
  assert.match(f.state.jobActions.get('b').error, /rejected/)
})

test('跨链接按原任务重试：防重复提交、按行提示、保留精确选择，部分成功不重下', async () => {
  const info = { title: 'first', ref: 'test-reference', source: 'ytdlp', assets: { videos: [{ id: 'V1', height: 720 }] } }
  const f = fixture({ info, parsedUrl: 'https://example.test/one', pick: { mode: 'video' } })
  const first = f.actions
  first.doDownload(); first.doDownload()
  assert.equal(f.calls.length, 1)
  const payload = f.at('/download').body
  assert.deepEqual(payload.info, { ref: 'test-reference' })
  assert.equal(payload.pick.videoId, 'V1')
  f.edit({ info: { title: 'second' }, parsedUrl: 'https://example.test/two', submitNote: '' })
  await f.reply('/download', { ok: true, job: job('a', 'running') })
  await f.reply('/jobs', queue(job('a', 'error')))
  assert.equal(f.state.submitNote, '')
  const retry = f.actions
  retry.runJobAction('a', 'retry'); retry.runJobAction('a', 'retry')
  assert.equal(f.calls.filter(c => c.route === '/download').length, 2)
  assert.deepEqual(f.at('/download').body, payload)
  await f.reply('/download', new Error('offline'))
  assert.match(f.state.jobActions.get('a').error, /offline/)
  f.actions.runJobAction('a', 'retry')
  await f.reply('/download', { ok: true, job: job('b', 'running') })
  assert.equal(f.state.jobActions.get('a').note, 'retried')
  assert.equal(f.state.submitNote, '')
  assert.deepEqual([...f.state.retryPayloads.keys()], ['b'])
  await f.reply('/jobs', queue({ ...job('b', 'done'), partial: true, items: [{ status: 'done' }, { status: 'error' }] }))
  assert.equal(f.state.retryPayloads.size, 0)
  assert.equal(f.state.jobActions.size, 0)
})

test('重试仅保留当前面板最近 50 份请求，成功或移出队列即释放', async () => {
  const f = fixture()
  for (let i = 0; i < 51; i++) f.actions.submittedJob(String(i), { pick: { videoId: i } })
  assert.equal(f.state.retryPayloads.size, 50)
  assert.equal(f.state.retryPayloads.has('0'), false)
  await f.reply('/jobs', queue(job('49', 'done'), job('50', 'error')))
  assert.deepEqual([...f.state.retryPayloads.keys()], ['50'])
})

test('总量未知或正在合并时不显示虚假的 100%；折叠画质保留当前项', () => {
  const { jobStats, visibleQualities } = fixture().actions
  const done = { status: 'done', parts: [{ total: 100, received: 100 }] }
  for (const active of [{ status: 'working', parts: [] }, { status: 'working', parts: [{ received: 1, total: 0 }] }, { ...done, status: 'muxing' }]) {
    const result = jobStats({ status: 'running', items: [done, active] })
    assert.equal(result.pct, null)
    assert.equal(result.indeterminate, true)
  }
  assert.equal(jobStats({ status: 'running', items: [{ status: 'working', parts: [{ total: 4, received: 1 }] }] }).pct, 25)
  assert.equal(jobStats({ status: 'done', items: [done] }).pct, 100)
  const groups = Array.from({ length: 7 }, (_, key) => ({ key }))
  assert.deepEqual(visibleQualities(groups, groups[6], false).map(g => g.key), [0, 1, 2, 3, 6])
  assert.equal(visibleQualities(groups, groups[6], true).length, 7)
})

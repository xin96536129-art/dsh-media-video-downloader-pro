// 执行面板的选择和请求处理函数；只替换网络、计时器与状态存储，不加载 React 或渲染 DOM。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, loadClient } from './client-harness.mjs'

const history = '/history?limit=200&view=local'
const job = (id, status) => ({ id, status })
const queue = (...jobs) => ({ ok: true, jobs })

test('同次渲染连击只能打开一个目录选择器或提交一次设置', async () => {
  const f = fixture({ proxyDraft: 'draft' })
  const first = f.panel.settings
  first.pickSaveDir(); first.pickSaveDir(); first.saveSetting('proxy', { proxy: 'draft' })
  assert.deepEqual(f.calls.map(c => c.route), ['/folder-picker'])
  await f.reply('/folder-picker', { ok: true, path: '/picked' })
  assert.equal(f.at('/settings').body.downloadDir, '/picked')
  f.panel.settings.saveSetting('proxy', { proxy: 'draft' })
  assert.equal(f.calls.length, 2)
  await f.reply('/settings', { ok: false, message: 'unavailable' })
  const next = f.panel.settings
  next.saveSetting('proxy', { proxy: 'draft' }); next.saveSetting('proxy', { proxy: 'draft' })
  assert.equal(f.calls.length, 3)
})

test('宿主拒绝访问时显示登录或权限提示，不将非 JSON 响应当作数据解析', async () => {
  const http = fetch => loadClient({ observe: true, fetch }).helpers
  for (const [status, key] of [[401, 'loginRequired'], [403, 'ownerRequired']]) {
    const { getJson, post, t } = http(async () => new Response('denied', { status }))
    for (const result of [await getJson('/jobs'), await post('/settings', {})]) assert.deepEqual(result, { ok: false, message: t(key) })
  }
  const { post } = http(async () => Response.json({ ok: false, message: 'bad input' }, { status: 400 }))
  assert.equal((await post('/settings', {})).message, 'bad input')
})

test('界面使用真实音轨能力；不可合流、不可转码时拦截提交，但允许独立图片及分轨保存', () => {
  const info = { canExtractAudio: false, source: 'ytdlp', assets: {
    videos: [{id:'v', group:'hd', height:720, merge:true}], covers: [{id:'c'}] } }
  const f = fixture({ info, status: {ffmpeg:{ ready:false }}, pick:{ mode:'video' } })
  const { buildSelection, selectionNotice } = f.helpers
  const { doDownload } = f.panel.source
  const selection = buildSelection(info, f.state.pick)
  assert.deepEqual(selection.modes, ['video','none'])
  assert.equal(selectionNotice(selection, 'bilibili', f.state.status).key, 'splitTracks')
  doDownload()
  assert.equal(f.state.submitErr, f.t('needMux'))
  f.edit({ info:{...info, canExtractAudio:true}, pick:{ mode:'audio' } })
  f.panel.source.doDownload()
  assert.equal(f.state.submitErr, f.t('needMp3'))
  assert.equal(f.calls.length, 0)
  f.edit({ pick:{ mode:'none', coverIds:['c'] } })
  f.panel.source.doDownload()
  assert.deepEqual(f.at('/download').body.pick, {cover:true,coverIds:['c']})
})

test('本地筛选不改历史，未知总量也能报告已收字节', () => {
  const { filterHistory, jobStats } = fixture().helpers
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
  f.panel.settings.startQr()
  await f.reply('/qr/start', { ok: true, key: 'first' })
  tick()
  f.panel.settings.startQr()
  await f.reply('/qr/start', { ok: true, key: 'second' })
  await f.reply('/qr/poll', { ok: true, state: 'ok' })
  assert.equal(f.state.qr.key, 'second')
  tick()
  await f.reply('/qr/poll', { ok: true, state: 'expired' })
  assert.equal(f.state.qrState, 'expired')
  assert.equal(f.timers.size, 0)
  f.panel.settings.startQr()
  await f.reply('/qr/start', { ok: true, key: 'third' })
  for (let i = 0; i < 3; i++) { tick(); await f.reply('/qr/poll', new Error('offline')) }
  assert.equal(f.state.qrState, 'error')
  assert.equal(f.timers.size, 0)
})

test('并发定位文件：按路径防重，乱序失败互不覆盖，成功只清除本行错误', async () => {
  const f = fixture()
  const { openFile } = f.panel.files
  openFile('/a'); openFile('/b'); openFile('/a')
  assert.deepEqual(f.calls.map(c => c.body.path), ['/a', '/b'])
  await f.reply('/open', { ok: false, message: 'missing b' }, 1)
  assert.equal(f.state.openActions.get('/a').busy, true)
  assert.equal(f.state.openActions.get('/b').error, 'missing b')
  f.panel.files.openFile('/a')
  assert.equal(f.calls.length, 2)
  await f.reply('/open', new Error('offline a'), 0)
  assert.match(f.state.openActions.get('/a').error, /offline a/)
  assert.equal(f.state.openActions.get('/b').error, 'missing b')
  f.panel.files.openFile('/a')
  assert.deepEqual(f.state.openActions.get('/a'), { busy: true })
  await f.reply('/open', { ok: true })
  assert.equal(f.state.openActions.has('/a'), false)
  assert.equal(f.state.openActions.get('/b').error, 'missing b')
  f.panel.files.openFile('/b')
  f.panel.files.reloadDirectory()
  await f.reply('/open', new Error('late'))
  assert.equal(f.state.openActions.size, 0)
})

test('目录选择器失败后点击和回车提交相同路径，取消不保存', async () => {
  for (const event of [{ type: 'click' }, undefined]) {
    const f = fixture()
    f.panel.settings.pickSaveDir()
    await f.reply('/folder-picker', { ok: false, message: 'manual' })
    assert.equal(f.state.saveDirEditing, true)
    f.edit({ saveDirDraft: '  /chosen folder  ' })
    f.panel.settings.saveHistoryDir(event)
    assert.deepEqual(f.at('/settings').body, { downloadDir: '/chosen folder' })
    await f.reply('/settings', { ok: false, message: 'unavailable' })
    assert.equal(f.state.saveDirErr, 'unavailable')
    assert.equal(f.state.saveDirDraft, '/chosen folder')
    assert.equal(f.state.saveDirSaving, false)
  }
  const f = fixture()
  f.panel.settings.pickSaveDir()
  await f.reply('/folder-picker', { ok: true, canceled: true })
  assert.equal(f.at('/settings'), undefined)
  f.panel.settings.pickSaveDir()
  await f.reply('/folder-picker', { ok: true, path: '/picked' })
  assert.equal(f.at('/settings').body.downloadDir, '/picked')
})

test('保存切换目录：旧配置/历史晚到不回滚，保留其他草稿和请求期间的新输入', async () => {
  const f = fixture({ settings: { downloadDir: '/old', proxy: '' }, dirDraft: '/next', proxyDraft: 'unsaved', history: ['old'] })
  f.panel.settings.loadSettings()
  f.panel.files.loadHistory()
  f.panel.settings.saveSetting('downloadDir', { downloadDir: '/next' })
  f.panel.settings.saveSetting('proxy', { proxy: 'unsaved' })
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
  f.panel.settings.saveSetting('proxy', { proxy: 'unsaved' })
  f.edit({ proxyDraft: '' })
  await f.reply('/settings', { ok: true, settings: { downloadDir: '/next', proxy: 'unsaved' } })
  assert.equal(f.state.proxyDraft, '', '提交后改回旧值也属于用户后续编辑')
  assert.equal(f.state.settingsSaved, '')
})

test('空闲轮询立即让位给活动任务；旧成功、旧失败和卸载后的响应均不可覆盖', async () => {
  const f = fixture()
  f.panel.queue.loadJobs()
  await f.reply('/jobs', queue())
  assert.deepEqual([...f.timers.values()], [15000])
  assert.equal(f.at(history), undefined)
  f.panel.queue.loadJobs(); f.panel.queue.loadJobs(); f.panel.queue.loadJobs()
  await f.reply('/jobs', queue(job('a', 'running')))
  await f.reply('/jobs', queue(), 1)
  await f.reply('/jobs', new Error('stale'), 2)
  assert.equal(f.state.jobs[0].status, 'running')
  assert.equal(f.state.jobsErr, '')
  assert.deepEqual([...f.timers.values()], [1200])
  f.panel.queue.loadJobs()
  await f.reply('/jobs', queue(job('a', 'done')))
  assert.deepEqual([...f.timers.values()], [15000])
  assert.equal(f.calls.filter(c => c.route === history).length, 1, '前一次扫描尚未完成，不并发重扫')
  await f.reply(history, { ok: true, items: [] })
  assert.equal(f.calls.filter(c => c.route === history).length, 2)
  f.panel.queue.loadJobs()
  f.dispose()
  await f.reply('/jobs', queue())
  assert.equal(f.state.jobs[0].status, 'done')
  assert.equal(f.timers.size, 0)
})

test('并发取消独立反馈；接受中止请求不代表任务已停止，终态才解锁', async () => {
  const f = fixture()
  const first = f.panel.queue
  first.runJobAction('a', 'cancel'); first.runJobAction('a', 'cancel')
  f.panel.queue.runJobAction('b', 'cancel')
  assert.deepEqual(f.calls.map(c => c.body.id), ['a', 'b'])
  await f.reply('/cancel', { ok: false, message: 'rejected' }, 1)
  await f.reply('/cancel', { ok: true }, 0)
  await f.reply('/jobs', queue(job('a', 'running'), job('b', 'running')))
  assert.equal(f.state.jobActions.get('a').busy, 'cancel')
  assert.match(f.state.jobActions.get('b').error, /rejected/)
  f.panel.queue.loadJobs()
  await f.reply('/jobs', queue(job('a', 'canceled'), job('b', 'running')))
  assert.equal(f.state.jobActions.has('a'), false)
  assert.match(f.state.jobActions.get('b').error, /rejected/)
})

test('跨链接按原任务重试：防重复提交、按行提示、保留精确选择，部分成功不重下', async () => {
  const info = { title: 'first', ref: 'test-reference', source: 'ytdlp', assets: { videos: [{ id: 'V1', height: 720 }] } }
  const f = fixture({ info, parsedUrl: 'https://example.test/one', pick: { mode: 'video' } })
  const first = f.panel.source
  first.doDownload(); first.doDownload()
  assert.equal(f.calls.length, 1)
  const payload = f.at('/download').body
  assert.deepEqual(payload.info, { ref: 'test-reference' })
  assert.equal(payload.pick.videoId, 'V1')
  f.edit({ info: { title: 'second' }, parsedUrl: 'https://example.test/two', submitNote: '' })
  await f.reply('/download', { ok: true, job: job('a', 'running') })
  await f.reply('/jobs', queue(job('a', 'error')))
  assert.equal(f.state.submitNote, '')
  const retry = f.panel.queue
  retry.runJobAction('a', 'retry'); retry.runJobAction('a', 'retry')
  assert.equal(f.calls.filter(c => c.route === '/download').length, 2)
  assert.deepEqual(f.at('/download').body, payload)
  await f.reply('/download', new Error('offline'))
  assert.match(f.state.jobActions.get('a').error, /offline/)
  f.panel.queue.runJobAction('a', 'retry')
  await f.reply('/download', { ok: true, job: job('b', 'running') })
  assert.equal(f.state.jobActions.get('a').note, f.t('retried'))
  assert.equal(f.state.submitNote, '')
  assert.deepEqual([...f.state.retryPayloads.keys()], ['b'])
  await f.reply('/jobs', queue({ ...job('b', 'done'), partial: true, items: [{ status: 'done' }, { status: 'error' }] }))
  assert.equal(f.state.retryPayloads.size, 0)
  assert.equal(f.state.jobActions.size, 0)
})

test('失败任务已有成品或标记部分成功时，拒绝整单重试并释放原请求', async () => {
  const jobs = [
    { ...job('partial', 'error'), partial: true },
    { ...job('saved', 'error'), items: [{ status: 'done', file: 'video.mp4' }, { status: 'error' }] },
    { ...job('failed', 'error'), items: [{ status: 'error' }] },
    job('running', 'running'),
  ]
  const f = fixture({ jobs, retryPayloads: new Map(jobs.map(j => [j.id, { pick: { videoId: j.id } }])) })
  for (const id of ['partial', 'saved', 'running']) f.panel.queue.runJobAction(id, 'retry')
  assert.deepEqual(f.calls.map(c => c.body.pick.videoId), [], '即使原请求仍在缓存也不能重下')
  f.panel.queue.loadJobs()
  await f.reply('/jobs', queue(...jobs))
  assert.deepEqual([...f.state.retryPayloads.keys()], ['failed', 'running'])
  f.panel.queue.runJobAction('failed', 'retry')
  assert.equal(f.at('/download').body.pick.videoId, 'failed')
})

test('重试仅保留当前面板最近 50 份请求，成功或移出队列即释放', async () => {
  const f = fixture()
  for (let i = 0; i < 51; i++) f.panel.queue.submittedJob(String(i), { pick: { videoId: i } })
  assert.equal(f.state.retryPayloads.size, 50)
  assert.equal(f.state.retryPayloads.has('0'), false)
  await f.reply('/jobs', queue(job('49', 'done'), job('50', 'error')))
  assert.deepEqual([...f.state.retryPayloads.keys()], ['50'])
})

test('总量未知或正在合并时不显示虚假的 100%；折叠画质保留当前项', () => {
  const { jobStats, visibleQualities } = fixture().helpers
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

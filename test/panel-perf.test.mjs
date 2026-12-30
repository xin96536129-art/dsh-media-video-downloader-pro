import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'vlens-panel-'))
after(() => rm(root, { recursive: true, force: true }))
Object.assign(process.env, { DSH_HOME: join(root, 'dsh'), DSH_PROFILE: 'panel', DSH_PROFILE_DIR: join(root, 'profile'),
  HOME: root, USERPROFILE: root, TEMP: root, TMP: root, VLENS_WORK_DIR: join(root, 'work'), VLENS_NO_AUTOPRUNE: '1' })
const { fixture } = await import('./client-harness.mjs')
const { authenticatedRoute } = await import('../lib/http/admission.mjs')
const { operationRoutes } = await import('../lib/http/operations.mjs')
const { createJob, settleJob, listJobs } = await import('../lib/jobs.mjs')
const local = '/history?limit=200&view=local'
const row = (id, status = 'running') => ({ id, status, items: [] })
const full = (...jobs) => ({ ok: true, revision: randomUUID(), jobs })
const poll = revision => '/jobs?revision=' + revision
const short = (revision, ...active) => ({ ok: true, revision, active })
const latest = f => f.calls.at(-1).route

test('owner route: only immutable rows are omitted; settlement, restart, expiry and eviction force a full list', async t => {
  const life = new AbortController(), owner = new AbortController()
  const { handler } = authenticatedRoute(operationRoutes({}), life.signal)
  async function request(path, status = 200, method = 'GET') {
    let data
    const res = { setHeader() {}, end(raw) { data = JSON.parse(raw) } }
    await handler({ method, url: '/api/video-lens' + path }, res, { principal: { kind: 'owner' }, signal: owner.signal })
    assert.equal(res.statusCode, status)
    return data
  }
  const empty = await request('/jobs')
  assert.ok(empty.revision)
  assert.deepEqual(await request(poll(empty.revision)), short(empty.revision))
  const fresh = await import('../lib/jobs.mjs?fresh')
  assert.deepEqual(fresh.pollJobs(empty.revision).jobs, [])
  const a = createJob('a', root, new AbortController())
  const b = createJob('b', root, new AbortController())
  const first = await request(poll(empty.revision))
  assert.deepEqual(first.jobs.map(j => j.id), [b.id, a.id])
  assert.deepEqual((await request('/jobs', 200, 'POST')).jobs, first.jobs)
  a.items.push({ kind: 'video', status: 'working', parts: [{ name: 'body', received: 7, total: 15, private: true }] })
  const patch = await request(poll(first.revision))
  assert.deepEqual(patch.active, JSON.parse(JSON.stringify(listJobs())))
  assert.equal('jobs' in patch, false)
  a.items[0].status = 'done'
  a.items.push({ status: 'error' })
  settleJob(a)
  const done = await request(poll(first.revision))
  assert.equal(done.jobs[1].partial, true)
  assert.deepEqual((await request(poll(done.revision))).active, [done.jobs[0]])
  for (let i = 0; i < 50; i++) settleJob(createJob('short', root))
  const bounded = await request(poll(done.revision))
  assert.equal(bounded.jobs.length, 51)
  assert.ok(!bounded.jobs.some(j => j.id === a.id))
  t.mock.method(Date, 'now', () => bounded.jobs[0].endedAt + 86400001)
  const remaining = await request(poll(bounded.revision))
  assert.deepEqual(remaining.jobs, [done.jobs[0]])
  settleJob(b)
  owner.abort()
  assert.equal((await request(poll(remaining.revision), 403)).ok, false)
  life.abort()
})

test('unchanged rows retain identity; nested progress, notes, errors and cancellation still propagate', async () => {
  const f = fixture(), a = row('a'), b = row('b'), closed = row('old', 'done')
  a.items.push({ status: 'working', parts: [{ received: 0 }] })
  const data = full(b, closed, a), path = poll(data.revision)
  f.panel.queue.loadJobs()
  await f.reply('/jobs', data)
  const state = f.panel.queue.state
  f.tick(1200)
  await f.reply(path, structuredClone(short(data.revision, b, a)))
  assert.equal(f.panel.queue.state, state)
  const next = structuredClone(a)
  next.items[0].parts[0].received = 123
  f.tick(1200)
  await f.reply(path, short(data.revision, b, next))
  assert.equal(f.state.jobs[2].items[0].parts[0].received, 123)
  assert.equal(f.state.jobs[1], closed)
  f.panel.queue.runJobAction('b', 'cancel')
  await f.reply('/cancel', { ok: true })
  const changed = { ...next, error: 'late', items: [{ ...next.items[0], note: 'note' }] }
  await f.reply(path, short(data.revision, b, changed))
  assert.deepEqual(f.state.jobs, [b, closed, changed])
  assert.equal(f.state.jobActions.get('b').busy, 'cancel')
  f.tick(1200)
  await f.reply(path, full(row('b','canceled'), closed, changed))
  assert.equal(f.state.jobActions.size, 0)
  assert.equal(latest(f), local)
  f.dispose()
})

test('wrong revision, incomplete, reordered or failed patch reads one full snapshot; stale results and remounts cannot reuse it', async () => {
  const a = row('a'), b = row('b'), data = full(a,b), r = data.revision
  for (const bad of [short(randomUUID(),a,b),short(r,a),short(r,b,a),short(r,a,a),short(r,a,b,b),
    short(r,a,row('b','done')),short(r,a,{...b,items:[null]}),{ ok:true,revision:'bad',jobs:[] },new Error('offline')]) {
    const f = fixture()
    f.panel.queue.loadJobs()
    await f.reply('/jobs', data)
    f.tick(1200)
    f.panel.queue.loadJobs()
    await f.reply(poll(r), bad)
    assert.equal(latest(f), '/jobs')
    assert.equal(f.state.jobs, data.jobs)
    await f.reply(poll(r), full(row('stale')), 0)
    await f.reply('/jobs', full(row('current')))
    assert.equal(f.state.jobs[0].id, 'current')
    f.dispose()
    f.panel.queue.loadJobs()
    assert.equal(latest(f), '/jobs')
    await f.reply('/jobs', short(r,a,b))
    assert.ok(f.state.jobsErr)
    assert.deepEqual(f.calls.map(c => c.route), ['/jobs', poll(r), poll(r), '/jobs', local, '/jobs'])
    f.dispose()
  }
})

test('visible relative dates use existing idle poll only; denied requests do not retry immediately', async t => {
  const f = fixture(), data = full(), path = poll(data.revision)
  let now = 120000
  t.mock.method(Date, 'now', () => now)
  f.panel.queue.loadJobs()
  await f.reply('/jobs', data)
  const before = f.panel.queue.state
  f.panel.queue.watchHistory(true)
  now += 60000
  f.tick(15000)
  await f.reply(path, short(data.revision))
  const after = f.panel.queue.state
  assert.notEqual(after, before)
  f.panel.queue.watchHistory(false)
  now += 60000
  f.tick(15000)
  await f.reply(path, short(data.revision))
  assert.equal(f.panel.queue.state, after)
  f.tick(15000)
  await f.reply(path, { ok:false, message:f.t('ownerRequired') })
  assert.equal(latest(f), path)
  f.tick(15000)
  assert.equal(latest(f), '/jobs')
  f.dispose()
  assert.equal(f.timers.size, 0)
})

test('history refreshes coalesce at requested depth; old view results cannot resume pagination', async () => {
  const page = (offset, n) => ({ok:true,more:true,downloadDir:'/dir',items:Array.from({length:n},(_,i)=>({path:`/dir/${offset+i}`,rowId:`new${offset+i}`}))})
  const f = fixture({history:page(0,400).items,historyOffset:400,historyDir:'/dir',historyLoaded:true})
  f.panel.files.loadHistory(true)
  for(let i=0;i<10;i++) f.panel.files.loadHistory('auto')
  assert.equal(f.calls.length,1)
  await f.reply(local+'&offset=400',page(400,200))
  const first = '/history?limit=500&view=local', tail = '/history?limit=100&view=local&offset=500'
  await f.reply(first,page(0,500))
  await f.reply(tail,page(500,100))
  assert.equal(f.state.historyOffset,600)
  assert.equal(f.state.history.length,600)
  assert.equal(f.calls.length,3)
  f.panel.files.loadHistory('auto')
  await f.reply(first,page(0,500))
  f.panel.files.changeHistoryView('downloads')
  await f.reply(tail,page(500,100))
  assert.deepEqual(f.state.history,[])
  await f.reply('/history?limit=200',page(0,200))
  assert.equal(f.state.historyOffset,200)
  f.dispose()
})

test('only empty starts skip scans; old locate failure and late submission preserve the new view', async () => {
  const f = fixture({ history:[{path:'/old',recordId:'r'}],url:'https://example.test/v',
    info:{ref:'old',assets:{videos:[{id:'v',qn:80}]}},pick:{mode:'video'} })
  f.panel.queue.loadJobs()
  const empty = full(), active = full(row('first'))
  await f.reply('/jobs',empty)
  f.tick(15000)
  await f.reply(poll(empty.revision),active)
  assert.equal(f.at(local),undefined)
  f.tick(1200)
  await f.reply(poll(active.revision),full({...row('second'),items:[{status:'done',parts:[]}]},row('first')))
  assert.equal(latest(f),local)
  f.panel.source.doDownload()
  f.panel.files.openFile('/old')
  f.panel.files.changeHistoryView('downloads')
  await f.reply('/history?limit=200',{ok:true,items:[]})
  const count=f.calls.length
  await f.reply('/open',{ok:false})
  assert.equal(f.calls.length,count)
  await f.reply('/download',{ok:true,job:{id:'started'}})
  assert.equal(f.state.activity,'history')
  assert.ok(f.state.retryPayloads.has('started'))
  f.dispose()
})

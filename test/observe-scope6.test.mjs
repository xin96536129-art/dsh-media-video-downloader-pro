import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { after, test } from 'node:test'
import { cleanup, harness, manifest, original, participant } from './observe-harness.mjs'

after(cleanup)
const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0)
let source
if (!missing) {
  const data = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=8:d=1',
    '-c:v', 'mpeg4', '-bf', '0', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { windowsHide: true })
  source = await manifest('scope', { title: 'Offline: eight frames', items: [{ kind: 'video', ...await original('scope', 'v.mp4', data) }] })
}
const run = (title, fn) => test(title, { skip: missing && 'FFmpeg required' }, async t => {
  const h = await harness()
  t.after(h.stop)
  const { agent, services, tool, hooks, jobs } = h
  let seq = 0, turn = 1, policy = 'ask'
  agent.session.isOwnSeq = k => k > 0
  services.approval.overrideOf = () => policy
  const notify = (type, data = {}, foreign = false) => hooks.get('session/event')(agent.session, { type, data, seq: foreign ? -1 : ++seq })
  const call = async (args, signal = new AbortController().signal) => {
    const callId = randomUUID()
    notify('tool/call', { name: tool.name, turn, callId })
    try { return await tool.execute(args, { agent, callId, signal }) }
    finally { notify('tool/result', { message: { source: { callId } } }) }
  }
  const open = async (delivery = 'task') => {
    const result = await call({ action: 'open', source, delivery })
    assert.equal(result.ok, true, result.message)
    const end = await jobs.get(result.jobId).done
    assert.equal(end.status, 'completed', end.detail)
    return { jobId: result.jobId, id: JSON.parse(end.result).mediaId, receipt: result.message }
  }
  const page = async (id, view, extra) => {
    const result = await call({ action: 'read', id, ...(view && { view }), ...extra })
    assert.equal(result.ok, true, result.message)
    return JSON.parse(result.message.split('\n')[1])
  }
  await fn({ ...h, call, open, page, notify, next: () => { notify('turn/end'); turn++ },
    policy: value => { policy = value; notify('approval/policy', { policy }) } })
})
const catalog = id => ({ action: 'read', id, view: { fields: ['catalog'] } })
const request = () => ({ action: 'open', source, delivery: 'task' })

run('bounded task: one prompt, same edition search, exact cursor and origin, foreign/session/release isolation', async h => {
  const { id, jobId, receipt } = await h.open()
  h.notify('model/selection', { provider: 'offline', model: 'image' })
  h.notify('approval/policy', { policy: 'ask' })
  for (const [i, kind] of ['runtime-context', 'skill-catalog', 'time-context'].entries()) {
    h.hooks.get('session/event')(h.agent.session, { type: 'user/message', seq: 25 + i, surfaceOp: 'append', data: { source: { kind } } })
    await h.page(id, { fields: ['catalog'] })
    assert.equal(h.approvals.length, 1)
  }
  h.hooks.get('llm/models-updated')('other-provider')
  const first = await h.page(jobId, { span: [0, 1], frames: 'all' })
  const last = await h.page(id, { cursor: first.cursor })
  const back = await h.page(jobId, { refs: [last.frames[1].ref], clean: true })
  const text = await h.page(id, null, { action: 'search', query: 'eight', scope: ['title'] })
  assert.equal(text.text.length, 1)
  assert.equal(back.frames[0].index, 7)
  assert.equal(back.frames[0].labelHeight, 0)
  assert.equal(back.frames[0].label, undefined)
  assert.equal(first.source.platform, 'inbox')
  assert.match(first.source.manifest, /^[a-f0-9]{16}$/)
  assert.equal(first.source.label, first.version.slice(0, 8).toUpperCase())
  for (const page of [first, last, back, text]) assert.deepEqual(page.source, first.source)
  assert.ok([...first.frames, ...last.frames].every(f => f.label.startsWith(first.source.label + '-')))
  assert.equal(new Set([...first.frames, ...last.frames].map(f => f.label)).size, 8)
  assert.equal((await h.tool.execute(catalog(id), { agent: participant() })).code, 'NOT_FOUND')
  assert.equal(h.approvals.length, 1)
  assert.ok(receipt.includes(first.source.manifest))
  for (const text of ['本次任务','同一会话','offline/image','小时','128 页','512 图','128 MiB','外发','历史','SHA-256 固定版本','动态取件']) {
    assert.ok(h.approvals[0].includes(text), text)
  }
  // An identical file opened again is a different operation.
  const another = await h.open('page')
  assert.equal((await h.call({ action: 'read', id: another.id, view: { refs: [last.frames[0].ref] } })).code, 'INVALID_REF')
  await h.page(another.id, { fields: ['catalog'] })
  await h.page(id, { fields: ['coverage'] })
  assert.equal(h.approvals.length, 3)
  await h.call({ action: 'release', id })
  assert.equal((await h.call(catalog(jobId))).code, 'NOT_FOUND')
})

run('no self-authorization or unverified call id, no inherited consent after rejection or user boundary', async h => {
  for (const arg of [{ ...request(), delivery: 1 }, { ...request(), approved: true }, { ...catalog('x'), delivery: 'task' }]) {
    assert.equal((await h.call(arg)).code, 'INVALID_INPUT')
  }
  assert.equal((await h.tool.execute(request(), { agent: h.agent, callId: 'unverified' })).code, 'APPROVAL_UNAVAILABLE')
  const approval = h.services.approval, ask = approval.request
  delete approval.overrideOf
  assert.equal((await h.call(request())).code, 'APPROVAL_UNAVAILABLE')
  approval.overrideOf = () => 'ask'
  const answers = ['rejected']
  approval.request = () => answers.shift()
  assert.equal((await h.call(request())).code, 'APPROVAL_REJECTED')
  assert.equal(h.jobs.size, 0)
  approval.request = ask
  const { id } = await h.open()
  h.notify('user/message')
  await h.page(id, { fields: ['catalog'] })
  assert.equal(h.approvals.length, 2)
  const again = await h.open()
  h.next()
  await h.page(again.id, { fields: ['catalog'] })
  assert.equal(h.approvals.length, 4)
})

run('task scopes cannot survive policy changes, model round trips, service replacement or aborted image persistence', async h => {
  const { id } = await h.open()
  h.policy('never')
  assert.equal((await h.call(catalog(id))).code, 'APPROVAL_REJECTED')
  assert.equal((await h.call(request())).code, 'APPROVAL_REJECTED')
  h.policy('ask')
  await h.page(id, { fields: ['catalog'] })
  assert.equal(h.approvals.length, 2)
  for (const change of ['model/selection','approval/policy']) {
    const { id } = await h.open()
    const count = h.approvals.length
    h.notify(change, {}, true)
    await h.page(id, { fields: ['catalog'] })
    assert.equal(h.approvals.length, count)
    h.notify(change); h.notify(change)
    await h.page(id, { fields: ['catalog'] })
    assert.equal(h.approvals.length, count + 1)
    await h.call({ action: 'release', id })
  }
  const other = await h.open()
  h.services.llm = { ...h.services.llm }
  assert.equal((await h.call(catalog(other.id))).code, 'RECEIVER_CHANGED')
  const path = await h.open(), controller = new AbortController(), save = h.services.attachments.saveImages
  h.services.attachments.saveImages = images => { controller.abort(); return save(images) }
  assert.equal((await h.call({ action: 'read', id: path.id, view: { at: [0] } }, controller.signal)).code, 'CANCELLED')
  assert.equal((await h.page(path.id, { fields: ['coverage'] })).coverage.toolResults, 0)
})

run('pending approval, scan, and image persistence cannot silently retarget an approved batch', async h => {
  const { agent, services } = h, ask = services.approval.request
  services.approval.request = args => {
    if (args.reason.includes('本次任务')) agent.options.model = 'text'
    return ask(args)
  }
  assert.equal((await h.call(request())).code, 'RECEIVER_CHANGED')
  assert.equal(h.jobs.size, 0)
  services.approval.request = ask; agent.options.model = 'image'
  const { id } = await h.open()
  const save = services.attachments.saveImages
  services.attachments.saveImages = images => { h.hooks.get('llm/adapters-updated')(); return save(images) }
  assert.equal((await h.call({ action: 'read', id, view: { at: [0.5] } })).code, 'RECEIVER_CHANGED')
  const before = h.approvals.length
  assert.equal((await h.page(id, { fields: ['coverage'] })).coverage.toolResults, 0)
  assert.equal(h.approvals.length, before + 1)
})

run('a task consent never covers optional history offloading', async h => {
  h.services.sessions = { messageProjections: [{ type: 'image/offload' }] }
  h.agent.session.deriveEventMessage = () => assert.fail('no completed response')
  h.agent.session.append = () => assert.fail('no history edits')
  const { id } = await h.open()
  const ask = h.services.approval.request
  h.services.approval.request = args => { ask(args); return 'rejected' }
  const result = await h.call({ action: 'read', id, view: { at: [0] }, offload: true })
  assert.equal(result.code, 'APPROVAL_REJECTED')
  assert.equal(h.approvals.length, 2)
  assert.match(h.approvals.at(-1), /永久省略/)
  assert.equal(h.saved.size, 0)
  assert.equal((await h.page(id, { fields: ['coverage'] })).coverage.toolResults, 0)
})

run('one bounded batch cannot authorize a second block of 128 reads', async h => {
  const { id } = await h.open()
  for (let i = 0; i < 128; i++) await h.page(id, { fields: ['catalog'] })
  assert.equal(h.approvals.length, 1)
  await h.page(id, { fields: ['catalog'] })
  assert.equal(h.approvals.length, 2)
  assert.match(h.approvals[1], /新一批读取额度.*仅授权本页.*offline\/image/)
  await h.page(id, { fields: ['catalog'] })
  assert.equal(h.approvals.length, 3)
  assert.doesNotMatch(h.approvals[2], /新一批读取额度/)
})

test('monotonic task expiration, stale callbacks and loss of the approval service fail closed', async t => {
  const { taskDelivery } = await import('../lib/observe/delivery.mjs')
  let tick = 1000, listener
  t.mock.method(performance, 'now', () => tick)
  const state = { approval: { request() {}, overrideOf: () => 'ask' }, attachments: {}, llm: {} }
  const ctx = { get: key => state[key], on(name, fn) { listener = fn } }
  const d = taskDelivery(ctx, v => v, () => ({ provider: 'offline', model: 'image' }), () => 0)
  const session = { isOwnSeq: () => true }, exec = { agent: { session }, callId: 'abc' }, usage = { batch: 0 }
  listener(session, { type: 'tool/call', data: { name: 'video_observe', turn: 1, callId: 'abc' } })
  const snap = {}, scope = d.propose(exec, usage)
  d.bind(snap, scope)
  tick += 3599999
  const check = d.guard(snap, exec, usage)
  check()
  tick++
  assert.throws(check, { code: 'APPROVAL_UNAVAILABLE' })
  assert.equal(d.guard(snap, exec, usage), undefined)
  d.bind(snap, d.propose(exec, usage))
  const service = state.approval
  delete state.approval
  assert.throws(() => d.guard(snap, exec, usage), { code: 'APPROVAL_UNAVAILABLE' })
  state.approval = service
  assert.equal(d.guard(snap, exec, usage), undefined)
})

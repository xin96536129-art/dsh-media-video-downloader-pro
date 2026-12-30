import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cleanup, harness, manifest, original } from './observe-harness.mjs'
import { pageOffload } from '../lib/observe/history.mjs'

after(cleanup)

function lifecycle() {
  const hooks = {}, logged = [], stop = new AbortController(), revision = new AbortController()
  const projections = [{ type: 'image/offload' }]
  const ctx = { get: key => key === 'sessions' && { messageProjections: projections }, on: (name, f) => { hooks[name] = f } }
  const session = { isOwnSeq: i => i >= 4, surface: { nodes: [1, 5, 6, 8] }, deriveEventMessage: e => e.data.message,
    append: (...args) => logged.push(args) }
  const prepare = pageOffload(ctx, s => s.original ?? s, stop.signal)
  const agent = { session }, exec = { agent, callId: 'abc' }
  const send = event => hooks['session/event'](session, event)
  const route = { provider: 'local', model: 'image' }
  const refs = [{ attachmentId: 'same' }, { attachmentId: 'same' }]
  const call = { type: 'tool/call', seq: 4, data: { name: 'video_observe', callId: 'abc', turn: 2, step: 3 } }
  const message = { role: 'tool', source: { kind: 'tool', callId: 'abc' }, toolCallId: 'abc', isError: false,
    content: [{ type: 'text', text: 'page' }, ...refs.map(attachment => ({ type: 'image', attachment: { ...attachment } }))] }
  const result = { type: 'tool/result', seq: 6, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 2, step: 3, message } }
  const reply = { type: 'assistant/message', seq: 8, surfaceOp: 'append', data: { turn: 2, step: 4,
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
    message: { source: { kind: 'model', ...route } } } }
  const end = (outcome = {}) => hooks['agent/assistant-stream']({ agent, frame: { type: 'end',
    outcome: { eventType: 'assistant/message', kind: 'committed', seq: 8, ...outcome } } })
  const deliver = () => { send(call); prepare(exec)?.('page', refs, route, revision.signal); send(result) }
  return { send, prepare, exec, call, result, reply, end, deliver, session, logged, message, projections, stop, revision }
}

test('only a committed reply can affect the exact approved tool-result occurrence', () => {
  const h = lifecycle()
  assert.equal(h.prepare(h.exec), undefined)
  h.deliver()
  h.send({ type: 'tool/result', seq: 5, sourceEventSeqs: [4], data: h.result.data, surfaceOp: 'append' })
  h.end()
  h.send(h.reply)
  assert.deepEqual(h.logged, [])
  h.end(); h.end()
  assert.deepEqual(h.logged, [['image/offload', { targets: [{ seq: 6, imageIndexes: [0, 1] }] }]])
  assert.ok(h.message.content.every(b => !b.offloaded))
  const partial = lifecycle()
  partial.deliver()
  partial.message.content[1].offloaded = true
  partial.send(partial.reply); partial.end()
  assert.deepEqual(partial.logged[0][1].targets, [{ seq: 6, imageIndexes: [1] }])
})

test('no history change on inherited, altered, interrupted, rerouted or expired work', () => {
  for (const change of [
    h => { h.call.seq = 2 }, h => { h.call.data.name = 'different' }, h => { h.result.sourceEventSeqs = [7] },
    h => { h.session.isOwnSeq = n => n !== 6 }, h => { h.message.isError = true }, h => { h.message.content.pop() },
    h => { h.message.content[1].attachment.attachmentId = 'other' }, h => { h.message.content[0].text = 'different' },
    h => { h.result.surfaceOp = 'replace' }, h => { h.result.data.turn++ }, h => { h.result.data.step++ },
    h => { h.reply.data.interrupted = true }, h => { h.reply.data.stream[0].chunk.reason.kind = 'length' },
    h => { h.reply.data.message.source.provider = 'other' }, h => { h.reply.data.message.source.model = 'other' },
    h => { h.reply.data.step++ }, h => { h.reply.data.turn++ }, h => { h.reply.seq = 7 },
    h => { h.session.surface.nodes = [1, 5, 8] }, h => { h.projections.length = 0 },
    h => { h.revision.abort() }, h => { h.stop.abort() },
  ]) {
    const h = lifecycle(); change(h); h.deliver(); h.send(h.reply); h.end()
    assert.deepEqual(h.logged, [], String(change))
  }
  for (const change of [
    h => h.send({ type: 'user/message' }), h => h.send({ type: 'turn/end' }),
    h => h.end({ kind: 'failed' }), h => h.end({ seq: 9 }), h => { h.projections.length = 0 },
    h => { h.exec.agent.session = { ...h.session } }, h => { h.session.append = () => { throw Error('missing projection') } },
  ]) {
    const h = lifecycle(); h.deliver(); h.send(h.reply); change(h); h.end()
    assert.deepEqual(h.logged, [], String(change))
  }
})

const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0)
test('real tool: previews preserve cursor and crop; detail reads the original and reauthorizes',
  { skip: missing && 'requires FFmpeg' }, async t => {
    const h = await harness(); t.after(h.stop)
    const bytes = execFileSync('ffmpeg', ['-nostdin','-v','error','-f','lavfi','-i','testsrc=s=960x480',
      '-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'], { windowsHide: true })
    const items = []
    for (let i = 1; i <= 2; i++) items.push({ kind: 'image', slot: i, ...await original('stills', `${i}.png`, bytes) })
    const id = await h.ready(await manifest('stills', { body: 'picture', items }))
    h.services.attachments.imageLimits.maxImagesPerMessage = 1
    const crop = [0, 0, 0.75, 1]
    const p = await h.page(id, { fields: ['frames'], items: [2,1], preview: true, crop })
    const tail = await h.page(id, { cursor: p.cursor })
    assert.equal(p.frames[0].item, 2); assert.equal(tail.frames[0].item, 1)
    assert.deepEqual(p.frames[0].previewSize, [640, 427])
    assert.deepEqual(tail.frames[0].previewSize, [640, 427])
    assert.equal(p.images[0].readUInt32BE(16), 640)
    assert.match(h.approvals.at(-1), /预览/)
    const detail = await h.page(id, { refs: [p.frames[0].areaRef] })
    assert.equal(detail.images[0].readUInt32BE(16), 720)
    assert.deepEqual(detail.frames[0].sourceBox, p.frames[0].sourceBox)
    assert.equal(detail.frames[0].previewSize, undefined)
    assert.doesNotMatch(h.approvals.at(-1), /预览/)
    const full = await h.page(id, { refs: [p.frames[0].ref] })
    assert.equal(full.images[0].readUInt32BE(16), 960)
    assert.equal(h.approvals.length, 5)
    assert.equal((await h.page(id, { preview: true })).overview, true)
    const before = h.approvals.length
    for (const view of [{ preview: 1 }, { preview: true, fields: ['body'] }, { language: 'zh' }, { words: true },
      { fields: ['levels'], span: [0,1], words: true }, { cursor: p.cursor, preview: false }]) {
      assert.equal((await h.call({ action: 'read', id, view })).code, 'INVALID_VIEW')
    }
    assert.equal((await h.call({ action: 'read', id, offload: true })).code, 'OFFLOAD_UNAVAILABLE')
    assert.equal((await h.call({ action: 'read', id, offload: true, view: { fields: ['body'] } })).code, 'INVALID_VIEW')
    assert.equal((await h.call({ action: 'read', id, offload: 'yes' })).code, 'INVALID_INPUT')
    assert.equal(h.approvals.length, before)
  })

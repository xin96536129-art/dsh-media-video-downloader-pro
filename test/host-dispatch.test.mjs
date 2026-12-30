import { test } from 'node:test'
import assert from 'node:assert/strict'
import { taskDelivery } from '../lib/observe/delivery.mjs'

test('Auto requires a live matching dispatch, not a preset, replay, stale turn or nested call', async () => {
  const hooks = {}, session = { id: 'fixture', isOwnSeq: () => true }, agent = { id: session.id, session }
  let asks = 0
  const services = {
    permissionPresets: { current: () => 'auto' }, agents: { currentInitiator: () => agent, get: () => agent },
    sessions: { get: () => session }, approval: { overrideOf: () => 'ask', request: () => { asks++ } },
  }
  const { dispatch } = taskDelivery({ on: (k, fn) => { hooks[k] = fn }, get: k => services[k] }, v => v)
  const name = 'video_observe', args = { action: 'list' }, definition = { name }
  const exec = { name, agent, definition, token: Symbol(), callId: 'a', rootCallId: 'a', arguments: args,
    toolStep: { agent, declares: d => d === definition }, signal: new AbortController().signal }
  const event = type => hooks['session/event'](session, { type, seq: 2, data: { name, callId: 'a', turn: 1 } })
  const blocked = fn => assert.throws(fn, { code: 'APPROVAL_UNAVAILABLE' })
  event('tool/call')
  blocked(() => dispatch(exec, args))
  let verify
  await hooks['tools/execute'](exec, async () => {
    event('approval/asked')
    verify = dispatch(exec, args)
    verify()
    blocked(() => dispatch({ ...exec }, args))
    blocked(() => dispatch(exec, { action: 'release' }))
    exec.parent = {}
    blocked(verify)
    delete exec.parent
    event('turn/end')
    blocked(verify)
  })
  blocked(verify)
  assert.equal(asks, 0)
})

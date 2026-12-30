// Each native Auto call goes through the host review pipeline. A live execution
// identity is evidence of dispatch, never a permission to run another call.
import { fail } from './clock.mjs'
import { editionKey } from './edition-key.mjs'

function policy(service, session) {
  try {
    if (!service?.request || typeof service.overrideOf !== 'function') return
    return service.overrideOf(session) ?? service.config?.policy ?? 'ask'
  } catch { return undefined }
}

export function taskDelivery(ctx, identity, route, generation) {
  const turns = new WeakMap(), scopes = new WeakMap()
  const executing = new WeakMap()
  ctx.on?.('tools/execute', async (exec, next) => {
    if (exec.name !== 'video_observe') return next()
    const session = exec.agent.session
    const auto = ctx.get('permissionPresets')?.current?.(session) === 'auto'
    const turn = active(exec)
    executing.set(exec, { auto, args: JSON.stringify(exec.arguments), id: exec.callId, turn, revision: turn?.revision })
    try { return await next() } finally { executing.delete(exec) }
  })
  ctx.on?.('session/event', (session, { type, data, seq, surfaceOp }) => {
    const key = identity(session)
    // An appended host context reminder is not another user instruction.
    if (type === 'user/message' && surfaceOp === 'append' && session.isOwnSeq?.(seq) &&
        ['runtime-context', 'skill-catalog', 'time-context'].includes(data?.source?.kind)) return
    if (type === 'turn/end' || type === 'turn/start' || type === 'user/message') {
      turns.get(key)?.end.abort()
      turns.delete(key)
      return
    }
    let turn = turns.get(key)
    // Even an A→B→A round trip with no intervening tool call is a boundary.
    if (turn && ['model/selection', 'approval/policy', 'permission/preset'].includes(type) && session.isOwnSeq?.(seq)) {
      const same = type === 'model/selection' ? turn.receiver && turn.receiver.provider === data.provider && turn.receiver.model === data.model
        : type === 'approval/policy' ? data.policy === 'ask' : turn.preset && data.preset === turn.preset
      if (!same) turn.revision++
    }
    // A review escalated to a person is still just one host decision.
    if (type === 'approval/asked' && data.toolName === 'video_observe' && data.callId &&
        turn && session.isOwnSeq?.(seq)) turn.asked.add(data.callId)
    if (type === 'step/end') { turn?.calls.clear(); turn?.asked.clear() }
    if (type === 'tool/result') turn?.calls.delete(data.message?.source?.callId)
    if (type !== 'tool/call' || !['video_observe','video_lens'].includes(data.name) || !data.callId ||
        !Number.isSafeInteger(data.turn) || !session.isOwnSeq?.(seq)) return
    if (!turn || turn.number !== data.turn) {
      turn?.end.abort()
      turn = { number: data.turn, revision: 0, calls: new Set(), asked: new Set(), attempts: new Map(), end: new AbortController() }
      turns.set(key, turn)
    }
    if (data.name === 'video_observe') turn.calls.add(data.callId)
  })

  function active(exec) {
    const turn = turns.get(identity(exec.agent.session))
    return turn?.calls.has(exec.callId) ? turn : undefined
  }

  function dispatch(exec, args) {
    const entry = executing.get(exec), { agent, callId } = exec, session = agent.session
    const preset = ctx.get?.('permissionPresets')?.current?.(session)
    if (!entry?.auto && preset !== 'auto') return
    const turn = entry?.turn, revision = entry?.revision
    const check = () => {
      const agents = ctx.get('agents')
      if (!entry?.auto || executing.get(exec) !== entry || !turn || turn !== active(exec) || turn.revision !== revision ||
          exec.parent !== undefined || exec.host !== undefined || !callId || entry.id !== callId || exec.rootCallId !== callId ||
          typeof exec.token !== 'symbol' || exec.name !== 'video_observe' || exec.definition?.name !== exec.name ||
          exec.toolStep?.agent !== agent || !exec.toolStep.declares(exec.definition) || agent.session !== session ||
          agents?.currentInitiator?.() !== agent || agents.get(agent.id) !== agent || ctx.get('sessions')?.get(agent.id) !== session ||
          ctx.get('permissionPresets')?.current?.(session) !== 'auto' || entry.args !== JSON.stringify(args) ||
          entry.args !== JSON.stringify(exec.arguments) || exec.signal?.aborted) fail('APPROVAL_UNAVAILABLE')
      const mode = policy(ctx.get('approval'), session)
      // Auto + never makes a host denial final. It does not veto an
      // already reviewed native call, and must never open a manual fallback.
      if (!['ask', 'never'].includes(mode)) fail('APPROVAL_UNAVAILABLE')
    }
    check()
    return check
  }

  function validate(scope, exec, usage) {
    try {
      const approval = ctx.get?.('approval')
      const mode = policy(approval, exec.agent.session)
      if (mode === 'never') fail('APPROVAL_REJECTED')
      if (mode !== 'ask' || scope.approval !== identity(approval) || !scope.turn || scope.turn !== active(exec) ||
          scope.batch !== usage.batch || performance.now() >= scope.until) fail('APPROVAL_UNAVAILABLE')
      const now = route(exec.agent)
      if (scope.provider !== now.provider || scope.model !== now.model || scope.generation !== generation(now.provider) ||
          scope.llm !== identity(ctx.get('llm')) || scope.attachments !== identity(ctx.get('attachments'))) fail('RECEIVER_CHANGED')
      if (scope.revision !== scope.turn.revision) fail('APPROVAL_UNAVAILABLE')
    } catch (error) {
      scope.revoked = true
      throw error
    }
    if (scope.revoked) fail('APPROVAL_UNAVAILABLE')
  }

  function propose(exec, usage) {
    const turn = active(exec)
    const receiver = route(exec.agent)
    const scope = { ...receiver, turn, revision: turn?.revision, generation: generation(receiver.provider), batch: usage.batch,
      approval: identity(ctx.get?.('approval')), llm: identity(ctx.get?.('llm')), attachments: identity(ctx.get?.('attachments')),
      until: performance.now() + 3600_000 }
    validate(scope, exec, usage)
    turn.receiver = receiver
    turn.preset = ctx.get?.('permissionPresets')?.current?.(exec.agent.session)
    return scope
  }

  // Bind only after bounded consent and all mandatory scans have succeeded.
  function bind(snapshot, scope) { scopes.set(editionKey(snapshot), scope) }

  function guard(snapshot, exec, usage) {
    const scope = scopes.get(editionKey(snapshot))
    if (!scope) return
    const changed = scope.turn.revision !== scope.revision
    if (changed) scope.revoked = true
    if (scope.revoked || scope.turn !== active(exec) || scope.batch !== usage.batch || performance.now() >= scope.until) {
      scope.revoked = true
      scopes.delete(editionKey(snapshot))
      if (changed && scope.turn === active(exec)) {
        if (policy(ctx.get?.('approval'), exec.agent.session) === 'never') fail('APPROVAL_REJECTED')
        const now = route(exec.agent)
        if (now.provider !== scope.provider || now.model !== scope.model) fail('RECEIVER_CHANGED')
      }
      return // legacy explicit page confirmation, never automatic renewal
    }
    const check = () => validate(scope, exec, usage)
    check()
    return check
  }
  return { dispatch, propose, validate, bind, guard, active, current: session => turns.get(identity(session)) }
}

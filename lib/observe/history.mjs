// Opt-in, per occurrence. Keep only live, matching tool calls; never reconstruct
// intent by scanning history, trusting model arguments, or matching a file hash alone.
export function pageOffload(ctx, identity, lifetime) {
  const states = new WeakMap()
  const supported = () => {
    try { return ctx.get?.('sessions')?.messageProjections?.some(p => p.type === 'image/offload') }
    catch { return false }
  }
  const matches = (msg, record) => msg?.role === 'tool' && !msg.isError && msg.source?.kind === 'tool' &&
    msg.source.callId === record.id && msg.toolCallId === record.id && msg.content?.length === record.images.length + 1 &&
    msg.content[0]?.type === 'text' && msg.content[0].text === record.text && record.images.every((id, i) => {
      const block = msg.content[i + 1]
      return block?.type === 'image' && block.attachment?.attachmentId === id
    })

  ctx.on?.('session/event', (session, event) => {
    const key = identity(session), { type, data, seq } = event
    let state = states.get(key)
    if (type === 'tool/call' && data.name === 'video_observe' && data.callId && session.isOwnSeq?.(seq)) {
      if (!state) {
        state = { calls: new Map(), pages: [] }
        states.set(key, state)
      }
      state.calls.set(data.callId, { id: data.callId, seq, turn: data.turn, step: data.step })
    }
    if (!state) return
    if (type === 'turn/end' || type === 'turn/start' || type === 'user/message') {
      states.delete(key)
      return
    }
    if (type === 'step/end') state.calls.clear()
    if (type === 'tool/result') {
      const id = data.message?.source?.callId, record = state.calls.get(id)
      state.calls.delete(id)
      if (!record?.images || data.error || event.surfaceOp !== 'append' || !session.isOwnSeq(seq) ||
          event.sourceEventSeqs?.length !== 1 || event.sourceEventSeqs[0] !== record.seq ||
          data.turn !== record.turn || data.step !== record.step || !matches(data.message, record)) return
      state.pages.push({ event, record })
    }
    if (type === 'assistant/message' && state.pages.length) {
      const finish = data.stream?.findLast?.(entry => entry.type === 'chunk' && entry.chunk?.type === 'finish')
      if (data.interrupted || event.surfaceOp !== 'append' || !session.isOwnSeq(seq) ||
          !['stop', 'tool-calls'].includes(finish?.chunk.reason?.kind)) {
        states.delete(key)
        return
      }
      // Do not cache response text or the assistant stream.
      state.reply = { seq, turn: data.turn, step: data.step, source: data.message?.source }
    }
  })

  // The committed stream end runs *after* append publication. Session observers
  // themselves may not re-enter append. Never offload on an attempt or a retry.
  ctx.on?.('agent/assistant-stream', ({ agent, frame }) => {
    if (frame?.type !== 'end' || !agent?.session || lifetime.aborted) return
    const session = agent.session, state = states.get(identity(session)), reply = state?.reply
    if (!reply) return
    const pages = state.pages.splice(0)
    state.reply = undefined
    if (frame.outcome?.eventType !== 'assistant/message' || frame.outcome.kind !== 'committed' || reply.seq !== frame.outcome.seq) return
    try {
      const { turn, step, source } = reply, nodes = session.surface.nodes
      if (!supported() || !nodes.includes(reply.seq) || source?.kind !== 'model') return
      const targets = []
      for (const { event, record } of pages) {
        if (record.turn !== turn || record.step + 1 !== step || event.seq >= reply.seq || record.revision.aborted ||
            record.provider !== source.provider || record.model !== source.model || !nodes.includes(event.seq)) continue
        const current = session.deriveEventMessage(event)
        if (!matches(current, record)) continue
        const imageIndexes = record.images.flatMap((_, i) => current.content[i + 1].offloaded ? [] : [i])
        if (imageIndexes.length) targets.push({ seq: event.seq, imageIndexes })
      }
      if (targets.length) session.append('image/offload', { targets })
    } catch { /* Optional optimization: if the Host declines, retain its normal history. */ }
  })

  return exec => {
    const session = exec.agent.session, record = states.get(identity(session))?.calls.get(exec.callId)
    if (!record || !session.deriveEventMessage || !session.append || !supported()) return
    return (text, refs, route, revision) => Object.assign(record, route,
      { revision, text, images: refs.map(ref => ref.attachmentId) })
  }
}

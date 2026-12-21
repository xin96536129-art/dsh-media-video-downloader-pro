import { prepare } from './engines/acquire.mjs'
import { badRequest } from './protocol.mjs'
import { serial } from './storage.mjs'

/** One credential revision for the tool and panel. Queue only local changes to the
 * shared credential state, never a network request or a transfer. */
export function createMediaAccess(loadConfig) {
  const write = serial()
  let current = new AbortController()
  function invalidate() {
    const previous = current
    current = new AbortController()
    previous.abort(badRequest('解析期间设置或登录状态已变更，请重新解析'))
  }
  function prepareProbe(signal) {
    return write(async () => {
      signal.throwIfAborted()
      const config = await loadConfig()
      signal.throwIfAborted()
      await prepare(config, signal)
      signal.throwIfAborted()
      return config
    })
  }
  return { write, invalidate, revision: () => current.signal, prepareProbe }
}

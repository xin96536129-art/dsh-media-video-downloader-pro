import { cancelJob, pollJobs } from '../jobs.mjs'
import { webUrl } from '../media.mjs'
import { badRequest, safeText } from '../protocol.mjs'

export function operationRoutes({
  loadConfig, readState, listDownloads, execute, universalProbe, download, probes, revision, recovery,
}) {
  const state = ({ signal }) => readState(AbortSignal.any([signal, revision()]))
  const jobs = ({ query }) => ({ ok: true, ...pollJobs(query.get('revision')) })
  async function history({ query, requireOwner, signal }) {
    const active = recovery && AbortSignal.any([signal, revision()])
    const guard = () => { requireOwner(); active.throwIfAborted() }
    const { downloadDir } = await loadConfig()
    requireOwner()
    const limit = Math.min(Math.max(Number(query.get('limit')) || 100, 1), 500)
    if (recovery) {
      active.throwIfAborted()
      const offset = Math.max(0, Math.trunc(Number(query.get('offset')) || 0))
      const items = await listDownloads(undefined, downloadDir, { guard, forLedger:true })
      guard()
      const view = query.get('view')
      return { ok: true, downloadDir, ...await recovery.list({ root: downloadDir, items, limit, offset, guard,
        local:view === 'local', retained:view === 'retained', sources:view === 'sources' }) }
    }
    const items = await listDownloads(limit, downloadDir)
    return { ok: true, items, downloadDir }
  }

  // Direct orders can probe. A preview selection can never silently migrate
  // to a new URL, edition, or account even when format numbers are reused.
  async function resolveMedia({ body, signal, requireOwner }, start) {
    const url = String(body.url || '').trim()
    try { webUrl(url) } catch (err) { throw badRequest(err.message) }
    const active = AbortSignal.any([signal, revision()])
    let info = start && probes.get(url, body.info?.ref)
    if (!info) {
      if (start && (body.info != null || body.pick != null || body.variantId != null || body.audioId != null)) {
        throw badRequest('原预览已失效或与当前链接不符，请重新解析后选择')
      }
      const result = await universalProbe(url, active)
      requireOwner()
      active.throwIfAborted()
      if (!result.ok) return { ok: false, message: safeText(result.message) }
      info = result.info
    }
    if (start) {
      const job = await download({ url, info, args: body, signal: active })
      return { ok: true, job }
    }
    const preview = probes.put(url, info)
    return { ok: true, info: preview, title: preview.title, duration: preview.duration, source: preview.source }
  }

  const tool = action => ({ body, signal }) => execute({ ...body, action }, { signal })
  const list = tool('list')
  return {
    '/state': { get: state, post: state },
    '/jobs': { get: jobs, post: jobs },
    '/history': { get: history, post: history },
    '/recover': { postJson: req => recovery.run(req, { loadConfig, universalProbe, download, revision }) },
    '/probe': { postJson: req => resolveMedia(req, false) },
    '/download': { postJson: req => resolveMedia(req, true) },
    '/cancel': { postJson: ({ body }) => ({ ok: cancelJob(String(body.id || '')) }) },
    '/understand': { postJson: tool('understand') },
    '/zoom': { postJson: tool('zoom') },
    '/list': { get: list, postJson: list },
    '/cleanup': { postJson: tool('cleanup') },
  }
}

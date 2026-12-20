import { cancelJob, listJobs } from '../jobs.mjs'
import { webUrl } from '../media.mjs'
import { badRequest, safeText } from '../protocol.mjs'

export function operationRoutes({
  loadConfig, readState, listDownloads, execute, universalProbe, download, probes, revision,
}) {
  const state = ({ signal }) => readState(AbortSignal.any([signal, revision()]))
  const jobs = () => ({ ok: true, jobs: listJobs() })
  async function history({ query, requireOwner }) {
    const { downloadDir } = await loadConfig()
    requireOwner()
    const limit = Math.min(Math.max(Number(query.get('limit')) || 100, 1), 500)
    const items = await listDownloads(limit, downloadDir)
    return { ok: true, items, downloadDir }
  }

  // Never accept a client-supplied plan. A missing, stale or mismatched handle
  // goes through the same probe as a preview, under the same account revision.
  async function resolveMedia({ body, signal, requireOwner }, start) {
    const url = String(body.url || '').trim()
    try { webUrl(url) } catch (err) { throw badRequest(err.message) }
    const active = AbortSignal.any([signal, revision()])
    let info = start && probes.get(url, body.info?.ref)
    if (!info) {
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
    '/probe': { postJson: req => resolveMedia(req, false) },
    '/download': { postJson: req => resolveMedia(req, true) },
    '/cancel': { postJson: ({ body }) => ({ ok: cancelJob(String(body.id || '')) }) },
    '/understand': { postJson: tool('understand') },
    '/zoom': { postJson: tool('zoom') },
    '/list': { get: list, postJson: list },
    '/cleanup': { postJson: tool('cleanup') },
  }
}

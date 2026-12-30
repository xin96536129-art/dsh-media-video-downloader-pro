import { probeCache } from '../protocol.mjs'
import { createMediaAccess } from '../media-access.mjs'
import { authenticatedRoute } from './admission.mjs'
import { fileRoutes } from './files.mjs'
import { createLogin } from './login.mjs'
import { operationRoutes } from './operations.mjs'

/** The plugin owns the route, in-flight requests, preview handles and pending QR. */
export function createPanelApi({
  loadConfig, readSettings, persistSettings, universalProbe, download, execute, readState, listDownloads, workDir,
  access = createMediaAccess(loadConfig), recovery,
}) {
  const lifetime = new AbortController()
  const probes = probeCache()
  const account = createLogin({ loadConfig, readSettings, persistSettings, clearProbes: probes.clear, access })
  const route = authenticatedRoute({
    ...account.routes,
    ...fileRoutes({ loadConfig, workDir, photo: probes.photo, revision: access.revision }),
    ...operationRoutes({
      loadConfig, readState, listDownloads, execute, universalProbe, download, probes, revision: access.revision, recovery,
    }),
  }, lifetime.signal)

  function dispose() {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    account.invalidate()
  }
  return { route, dispose }
}

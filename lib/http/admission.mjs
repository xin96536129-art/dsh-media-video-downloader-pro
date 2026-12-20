import { badRequest, readJsonBody, safeText } from '../protocol.mjs'

const PREFIX = '/api/video-lens'
const FORBIDDEN = '需要有效的 DSH 所有者身份'

export class RawResponse {
  constructor(status, body, headers = {}) {
    this.status = status
    this.body = body
    this.headers = headers
  }
}

function send(res, status, data) {
  if (data instanceof RawResponse) {
    res.statusCode = data.status
    for (const [key, value] of Object.entries(data.headers)) res.setHeader(key, value)
    res.end(data.body)
    return
  }
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(data))
}

// WebServer authenticates the request and checks Origin. Only the admitted owner
// can operate this panel, and a Peer can be revoked at any await, including upload.
export function authenticatedRoute(routes, lifetime) {
  return {
    kind: 'prefix', path: PREFIX, auth: 'required',
    async handler(req, res, peer) {
      const fail = (status, message) => send(res, status, { ok: false, message })
      if (!peer) return fail(401, '请先登录 DSH')
      const admitted = () => peer.principal?.kind === 'owner' && peer.signal instanceof AbortSignal
        && peer.signal.aborted === false && !lifetime.aborted
      function requireOwner() {
        if (!admitted()) throw badRequest(FORBIDDEN, 403)
      }
      try {
        requireOwner()
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const path = url.pathname.startsWith(PREFIX + '/') ? url.pathname.slice(PREFIX.length) : '/'
        const endpoint = routes[path]
        if (req.method !== 'POST' && !endpoint?.get) return fail(405, '请使用 POST')
        if (req.method !== 'POST' && req.method !== 'GET') return fail(405, '不支持的请求方法')

        // `post` accepts no payload (including legacy POST reads). Only `postJson`
        // consumes client data, always through the same size and shape checks.
        const get = req.method === 'GET'
        const handle = get ? endpoint.get : endpoint?.post ?? endpoint?.postJson
        const body = get || endpoint?.post ? {} : await readJsonBody(req)
        requireOwner()
        if (!handle) return fail(404, 'unknown route ' + safeText(path))
        const signal = AbortSignal.any([peer.signal, lifetime])
        const result = await handle({ body, query: url.searchParams, signal, requireOwner })
        requireOwner()
        send(res, 200, result)
      } catch (err) {
        try {
          if (!admitted()) return fail(403, FORBIDDEN)
          const status = [400, 403, 413].includes(err?.statusCode) ? err.statusCode : 500
          fail(status, safeText(err?.message || err))
        } catch { /* Connection closed. */ }
      }
    },
  }
}

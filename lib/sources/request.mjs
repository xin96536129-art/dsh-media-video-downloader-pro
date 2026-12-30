// One transport boundary for save and observe. The adapter still owns the URL,
// credentials, redirect policy and byte/edition checks. Never retain a URL,
// statusText, remote message, raw exception or response body in a diagnosis.
const stages = {
  short: '短链解析', manifest: '作品清单', detail: '作品详情', pin: '媒体预检',
  transfer: '原件传输', audio: '音轨传输', image: '图片传输', captions: '字幕获取',
}
const reasons = {
  restricted: '访问受限，请确认访问权限。', rate: '请求过于频繁，请稍后重试。',
  condition: '请求条件未满足，请核对来源后重新解析。',
  missing: '未找到请求的资源，请核对链接或重新解析。',
  busy: '服务暂不可用，请稍后重试。', rejected: '请求未被接受，请核对链接或重新解析。',
  changed: '版本校验条件不再满足，请重新解析。',
  tail: '传输中断后未能核实同版尾段的响应或字节范围，未整件重试。',
  timeout: '请求超时，请检查网络或稍后重试。', dns: '域名解析失败，请检查网络或稍后重试。',
  connect: '连接失败或中断，请检查网络或稍后重试。', tls: '安全连接验证失败，请检查网络和系统时间。',
  unknown: '请求未完成，具体原因未确认。请检查网络或稍后重试。',
  redirect: '未取得有效的分享跳转地址，请核对链接。',
  invalid: '没有取得可识别的作品数据，请核对链接或稍后重试。',
  reported: '站点报告错误，具体原因未确认。请核对链接或稍后重试。',
  credentials: '无法读取已配置的登录文件，请检查文件和权限。',
  loginUnknown: '无法确认登录状态，请稍后重新解析。',
  signedOut: '站点返回未登录，请检查本站登录配置。',
}
const diagnoses = new WeakMap()
const requests = new WeakMap()
const guards = new WeakSet()
export const requestDetail = error => diagnoses.get(error)?.detail
export const missingEndpoint = error => diagnoses.get(error)?.status === 404
export const requestStatus = error => diagnoses.get(error)?.status

// Only local checks inside a fetch/stream adapter can veto I/O as a budget,
// integrity or policy violation. A remote failure's .code is not authority.
export function sourceCheck(code, item) {
  const error = Object.assign(new Error('来源请求未通过核验'), { code, ...(item && { item }) })
  guards.add(error)
  throw error
}

// A verified 206 or checksum transform can be exposed as a new Response.
export function mediaResponse(source, body, headers) {
  const response = new Response(body, { headers })
  requests.set(response, requests.get(source))
  return response
}

function diagnosis(detail, code, status, item) {
  const error = new Error(detail)
  error.code = code
  if (Number.isInteger(item) && item >= 1 && item <= 100) error.item = item
  // Only a locally constructed message can cross the durable job boundary.
  diagnoses.set(error, { detail, code, status })
  return error
}

export function sourceIssue(stage, reason, { status, item } = {}) {
  const prefix = Number.isInteger(status) && status >= 400 && status <= 599 ? `HTTP ${status}，` : ''
  const label = Object.hasOwn(stages, stage) ? stages[stage] : '取件'
  const detail = `${label}：${prefix}${Object.hasOwn(reasons, reason) ? reasons[reason] : reasons.unknown}`
  const code = ['restricted', 'rate', 'condition', 'signedOut'].includes(reason) ? 'SOURCE_RESTRICTED'
    : reason === 'changed' ? 'VERSION_CHANGED' : reason === 'tail' ? 'INTEGRITY_FAILED' : 'SOURCE_UNAVAILABLE'
  return diagnosis(detail, code, status, item)
}

const pageChecks = {
  status: '响应状态不是 200', body: '缺少响应体', unit: 'Content-Range 不应出现',
  length: 'Content-Length 无效', maximum: 'Content-Length 超过详情页上限',
  type: 'Content-Type 缺失或不是 HTML', size: '响应体超过详情页上限', mismatch: '实收字节数与 Content-Length 不符',
  truncated: '分享页 _ROUTER_DATA 脚本不完整', duplicate: '分享页 _ROUTER_DATA 重复',
  invalid: '分享页 _ROUTER_DATA 不是有效 JSON',
}
export function pageIssue(check, status) {
  const http = Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}，` : ''
  const reason = Object.hasOwn(pageChecks, check) ? pageChecks[check] : '响应格式异常'
  return diagnosis(`作品详情：${http}${reason}。`, 'INTEGRITY_FAILED', status)
}

// Header names are local constants; neither values nor exception text belong here.
const pinChecks = {
  unsupported: ['未取得媒体元数据', 'SOURCE_UNAVAILABLE'],
  challenge: ['收到 WWW-Authenticate 或 Proxy-Authenticate 认证限制，未继续', 'SOURCE_RESTRICTED'],
  retry: ['收到 Retry-After 重试限制，未继续', 'SOURCE_RESTRICTED'],
  disallowed: ['Allow 未列出 GET，未继续', 'SOURCE_RESTRICTED'],
  blocked: ['跳转地址命中作品访问限制，未请求', 'SOURCE_RESTRICTED'],
  address: ['媒体地址或响应来源不符', 'SOURCE_MISMATCH'],
  location: ['Location 缺失、跳转不受信或不允许跳转', 'SOURCE_MISMATCH'],
  rendition: ['跳转的作品标识或画质与原档请求不符', 'SOURCE_MISMATCH'],
  limit: ['跳转循环或超过媒体预检请求上限', 'SOURCE_MISMATCH'],
  status: ['响应状态不符合预检协议'], ignored: ['未按 Range 返回 206，已取消响应体'],
  encoding: ['Content-Encoding 非 identity'], transfer: ['Transfer-Encoding 异常或与 Content-Length 冲突'],
  length: ['Content-Length 非有效正整数字节数'], missingLength: ['缺少 Content-Length'],
  type: ['Content-Type 异常或不是所需媒体'], missingType: ['缺少 Content-Type'],
  missingTag: ['缺少强 ETag'], weakTag: ['ETag 为弱标识'], tag: ['ETag 格式异常或不唯一'],
  ranges: ['Accept-Ranges 未允许字节范围'], unit: ['Content-Range 不应出现'],
  span: ['Content-Range 不是首字节及有效总长'], count: ['首字节 Content-Length 不为 1'],
  empty: ['没有收到首字节'], long: ['首字节响应超过 1 字节'],
  changedTag: ['ETag 与 HEAD 不符', 'VERSION_CHANGED'], changedType: ['Content-Type 与 HEAD 不符', 'VERSION_CHANGED'],
  changedSize: ['Content-Range 总长与 HEAD 的 Content-Length 不符', 'VERSION_CHANGED'],
  fileSize: ['媒体总字节数与清单 data_size 不符'],
  declared: ['原画字节数与清单不一致，请重新解析', 'SOURCE_MISMATCH'],
}
export function pinIssue(check, { method, status } = {}) {
  const request = diagnoses.get(check)
  const field = typeof check === 'string' && Object.hasOwn(pinChecks, check) && pinChecks[check]
  if (!request && !field) return check // preserve cancellation, budget and policy errors
  const prefix = '媒体预检：'
  const phase = method === 'GET' ? '首字节 GET ' : method === 'HEAD' ? 'HEAD ' : ''
  const http = !request?.status && Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}，` : ''
  const reason = request ? request.detail.replace(/^媒体预检：/, '') : `${field[0]}。`
  const code = request?.code ?? field[1] ?? 'INTEGRITY_FAILED'
  return diagnosis(`${prefix}${phase}${http}${reason}`, code, request?.status ?? status)
}

function httpReason(status, conditional) {
  if (status === 412) return conditional ? 'changed' : 'condition'
  if ([401, 403, 407, 451].includes(status)) return 'restricted'
  if (status === 429) return 'rate'
  if (status === 404 || status === 410) return 'missing'
  if (status === 408 || status === 504) return 'timeout'
  if (status === 503 || status === 502) return 'busy'
  return status >= 500 ? 'unknown' : 'rejected'
}

function networkReason(error) {
  try {
    for (const cause of [error, error?.cause]) {
      const code = cause?.code
      if (cause?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)) return 'timeout'
      if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'dns'
      if (['ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET'].includes(code)) return 'connect'
      if (['CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT'].includes(code)) return 'tls'
    }
  } catch { /* a foreign exception is not a source of diagnostic text */ }
}

function failure({ stage, signal, item }, error, fallback) {
  if (signal?.aborted) {
    if (networkReason(signal.reason) === 'timeout') return sourceIssue(stage, 'timeout', { item })
    return Object.assign(new Error('已取消'), { code: 'ABORTED' })
  }
  if (guards.has(error)) return error
  const reason = networkReason(error) ?? fallback
  return reason && sourceIssue(stage, reason, { item })
}

// Headers may arrive before a timeout or disconnect. Do not turn a disk,
// checksum, budget or decoder failure into a network failure in a pipeline.
function bodyIssue(response, error, fallback) {
  const ctx = requests.get(response)
  // A conditional tail request can fail while reading the first response.
  if (ctx && !ctx.signal?.aborted && diagnoses.has(error)) return error
  return ctx && failure(ctx, error, fallback)
}

// Only the transport reader may report an interrupted body, before mapping
// errors to public diagnoses. Neither clean EOF nor caller abort is a retry.
export function interrupted(response, error) {
  const ctx = requests.get(response)
  if (!ctx || ctx.signal?.aborted || guards.has(error)) return false
  try {
    if (error?.name === 'AbortError') return false
    return ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT'].includes(error?.code ?? error?.cause?.code)
  } catch { return false }
}

export async function sourceText(response) {
  try { return await response.text() }
  catch (error) { throw bodyIssue(response, error, 'unknown') }
}

// Translate errors at the reader, before they become indistinguishable from
// downstream file/verification errors. Local sources keep their own contract.
export function sourceBody(response) {
  if (!requests.has(response)) return response.body
  const reader = response.body.getReader()
  return new ReadableStream({
    async pull(out) {
      try {
        const { done, value } = await reader.read()
        if (done) out.close()
        else out.enqueue(value)
      } catch (error) {
        throw bodyIssue(response, error, 'unknown')
      }
    },
    cancel() { return reader.cancel().catch(() => {}) },
  }, { highWaterMark: 0 })
}

export async function sourceRequest(stage, url, init, { fetchImpl = globalThis.fetch, item, allowRangeProbe = false, exact = false } = {}) {
  const ctx = { stage, signal: init.signal, item }
  let res
  try {
    init.signal?.throwIfAborted()
    res = await fetchImpl(url, init)
    init.signal?.throwIfAborted()
  } catch (error) {
    await res?.body?.cancel().catch(() => {})
    throw failure(ctx, error, 'unknown')
  }
  const { status } = res
  if (exact && (res.redirected || res.url && res.url !== url)) {
    await res.body?.cancel().catch(() => {})
    throw Object.assign(new Error('请求来源不一致'), { code: 'SOURCE_MISMATCH', item, ...(Number.isInteger(status) && { status }) })
  }
  // A 404 on an ordinary request (including the byte GET) stays terminal.
  const probe = stage === 'pin' && allowRangeProbe && init.method === 'HEAD' &&
    [405, 501].includes(status)
  if (status >= 400 && !probe) {
    await res.body?.cancel().catch(() => {})
    throw sourceIssue(stage, httpReason(status, status === 412 && new Headers(init.headers).has('If-Match')), { status, item })
  }
  requests.set(res, ctx)
  return res
}

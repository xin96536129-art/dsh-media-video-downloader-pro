/** Metadata requests are confined to the provider. Once pinned, the media
 * request may not redirect, switch CDN, inherit cookies or transcode. */
import { request } from 'node:https'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { Readable } from 'node:stream'
import { completeRangeBytes } from '../engines/stream.mjs'
import { digest, reject } from './manifest.mjs'
import { interrupted, mediaResponse, requestDetail, sourceBody, sourceCheck, sourceIssue, sourceRequest } from './request.mjs'

const redirects = new Set([301, 302, 303, 307, 308])
const positive = n => Number.isSafeInteger(n) && n > 0
const types = {
  video: /^(?:video\/(?:mp4|webm|quicktime|x-matroska)|application\/octet-stream)$/,
  audio: /^(?:audio\/(?:mp4|x-m4a|webm|flac|wav|x-wav|mpeg)|application\/octet-stream)$/,
  image: /^image\/(?:jpeg|png|webp)$/,
}
export const discard = async res => { await res?.body?.cancel().catch(() => {}) }

export function address(value, allowed) {
  if (typeof value !== 'string' || value.length > 8192 || !/^https:\/\//.test(value) || /[\x00-\x20\x7f\\#]/.test(value)) reject('SOURCE_MISMATCH')
  let url
  try { url = new URL(value) } catch { reject('SOURCE_MISMATCH') }
  if (url.username || url.password || url.port || !allowed(url.hostname) || /\.(?:m3u8|mpd|ism)\/?$/i.test(url.pathname)) reject('SOURCE_MISMATCH')
  return url
}

// Generic extractors do not get authority to reach the host/LAN via an
// arbitrary URL. Use only public IPv4 for this path; connect to the exact
// address checked, with normal TLS verification of the original host.
const denied = new BlockList()
for (const [net, bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],
  ['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]]) denied.addSubnet(net, bits)

export const publicHost = name => !isIP(name) && name.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name) && !/\.(?:local|localhost|internal|lan|home|onion)$/.test(name)
export async function publicFetch(href, { method, signal, headers }) {
  let url
  try { url = address(href, publicHost) } catch { sourceCheck('SOURCE_MISMATCH') }
  signal.throwIfAborted()
  const results = await lookup(url.hostname, { family: 4, all: true })
  if (!results.length || results.some(row => row.family !== 4 || denied.check(row.address))) sourceCheck('SOURCE_RESTRICTED')
  signal.throwIfAborted()
  return new Promise((resolve, rejectRequest) => {
    const req = request(url, { method, signal, headers, agent: false, family: 4,
      lookup: (_, opts, callback) => opts.all ? callback(null, [results[0]]) : callback(null, results[0].address, 4) }, res => {
      const h = new Headers()
      for (let i = 0; i < res.rawHeaders.length; i += 2) h.append(res.rawHeaders[i], res.rawHeaders[i + 1])
      if (method === 'HEAD') res.resume()
      const body = method === 'HEAD' ? null : Readable.toWeb(res, { strategy: { highWaterMark: 1 << 20, size: b => b.length } })
      resolve({ status: res.statusCode, headers: h, body, url: href, redirected: false })
    })
    req.once('error', rejectRequest)
    req.end()
  })
}

export async function exchange(ctx, url, { method = 'GET', headers, signal, media = false, stage = 'pin' } = {}) {
  if (ctx.denied?.(url.href)) reject('SOURCE_RESTRICTED')
  const active = AbortSignal.any([ctx.signal, signal, !media && AbortSignal.timeout(20000)].filter(Boolean))
  return sourceRequest(stage, url.href, { method, credentials: 'omit', redirect: 'manual', signal: active,
    headers: { 'Accept-Encoding': 'identity', ...headers } }, { fetchImpl: ctx.fetchImpl, exact: true, item: ctx.item, allowRangeProbe: stage === 'pin' })
}

const invalid = () => reject('INTEGRITY_FAILED')

// A selection is not an edition. A missing validator on a single download
// forbids a tail request, not the download. Contradictions still fail.
function wireFields(res, kind, fail, { gaps = false, allowMissingTag = false } = {}) {
  const h = res.headers, type = h.get('content-type'), mime = type?.split(';')[0].trim().toLowerCase()
  const length = h.get('content-length'), unit = h.get('content-range'), etag = h.get('etag')
  const transfer = h.get('transfer-encoding')
  if (!/^identity$/i.test(h.get('content-encoding') ?? 'identity')) fail('encoding')
  if (transfer !== null && (length !== null || !/^chunked$/i.test(transfer))) fail('transfer')
  if (length !== null && (!/^[1-9]\d*$/.test(length) || !positive(Number(length)))) fail('length')
  if (type?.replace(/"(?:[^"\\]|\\.)*"/g, '').includes(',')) fail('type')
  if (!gaps && type === null) fail('missingType')
  if (type !== null && !types[kind].test(mime)) fail('type')
  if (!allowMissingTag && etag === null) fail('missingTag')
  if (allowMissingTag && etag && /^W\/"[\x21\x23-\x7e]{0,256}"$/.test(etag)) {
    return { mime, etag: null, weakTag: etag, length, unit }
  }
  if (etag !== null && !/^"[\x21\x23-\x7e]{1,256}"$/.test(etag)) fail('tag')
  return { mime, etag, length, unit }
}

export function preflightHeaders(res, kind, { method, allowGaps = false, allowMissingTag = false, fail = invalid }) {
  const head = method === 'HEAD'
  const allowWhole = allowMissingTag && allowGaps
  if (!head && !allowWhole && res.status === 200) fail('ignored')
  if (head ? res.status !== 200 : res.status !== 206 && !(allowWhole && res.status === 200)) fail('status')
  const { length, unit, mime, etag, weakTag } = wireFields(res, kind, fail, { gaps: allowGaps, allowMissingTag })
  const fields = { mime, etag, ...(weakTag && { weakTag }) }
  if (res.status === 200) {
    if (unit !== null) fail('unit')
    if (!head && length === null) fail('missingLength')
    return length === null ? fields : { bytes: Number(length), ...fields }
  }
  if (length !== '1' && !(length === null && allowGaps)) fail('count')
  const range = allowGaps ? /^bytes 0-0\/(\d+)$/i : /^bytes 0-0\/(\d+)$/
  const bytes = Number(range.exec(unit)?.[1])
  if (!positive(bytes)) fail('span')
  return { bytes, ...fields }
}

export function pinnedHeaders(res, kind, stage, tail, allowMissingTag = false) {
  if (res.status === 412) reject('VERSION_CHANGED')
  if (stage === 'head' || stage === 'probe') return preflightHeaders(res, kind, { method: stage === 'head' ? 'HEAD' : 'GET' })
  const { length, unit, mime, etag, weakTag } = wireFields(res, kind, invalid, { allowMissingTag })
  let bytes
  if (stage === 'tail') {
    bytes = tail.bytes
    if (res.status !== 206 || length !== String(bytes - tail.offset) ||
        unit !== `bytes ${tail.offset}-${bytes - 1}/${bytes}`) reject('INTEGRITY_FAILED')
  } else if (stage === 'media' && res.status === 206) {
    // Only after approval: one complete range, never a multipart response,
    // conflicting framing, or multiple media types folded into one header.
    bytes = completeRangeBytes(unit, length)
  } else {
    if (res.status !== 200 || unit !== null) reject('INTEGRITY_FAILED')
    bytes = length === null && stage === 'media' ? tail?.expectedBytes : Number(length)
  }
  if (!positive(bytes)) reject('INTEGRITY_FAILED')
  return { bytes, mime, etag, ...(weakTag && { weakTag }) }
}

// A provider may support other, weaker checks for an uninterrupted GET.
// Those checks never grant authority to combine two responses.
export function resumePin(head, kind, bytes, stage = 'head') {
  if (!['video', 'audio'].includes(kind) || bytes < 2 || !/^bytes$/i.test(head.headers.get('accept-ranges') ?? 'bytes')) return
  try {
    const meta = pinnedHeaders(head, kind, stage)
    if (meta.bytes === bytes) return meta
  } catch { /* keep the provider's original single-response contract */ }
}

// Join before the ordinary whole-object hash, disk accounting and decoder.
// Never reopen a partial file or use a ranged response as a new pin.
export function resumeBody(res, kind, proof, resume, requestTail) {
  if (!proof || typeof resume !== 'function') return res.body
  const { bytes, mime, etag } = proof
  const first = resumePin(res, kind, bytes, 'media')
  if (!first || first.mime !== mime || first.etag !== etag) return res.body
  const stage = kind === 'video' ? 'transfer' : 'audio'
  let reader = res.body.getReader(), offset = 0, stopped = false, resumed = false
  return new ReadableStream({
    async pull(out) {
      let step
      try { step = await reader.read() }
      catch (error) {
        if (stopped || resumed || !offset || offset >= bytes || !interrupted(res, error) || resume(bytes - offset) !== true) throw error
        resumed = true
        let tail
        try {
          tail = await requestTail(`bytes=${offset}-${bytes - 1}`)
          if (stopped) return await discard(tail)
          const next = pinnedHeaders(tail, kind, 'tail', { offset, bytes })
          if (next.etag !== etag || next.mime !== mime) throw sourceIssue(stage, 'changed')
          if (!tail.body) reject('INTEGRITY_FAILED')
          reader = tail.body.getReader()
        } catch (failure) {
          await discard(tail)
          if (failure?.code === 'INTEGRITY_FAILED') throw sourceIssue(stage, 'tail')
          if (!requestDetail(failure) && ['SOURCE_MISMATCH', 'SOURCE_RESTRICTED'].includes(failure?.code)) sourceCheck(failure.code)
          throw failure
        }
        step = await reader.read()
      }
      if (stopped) return
      if (step.done) {
        if (resumed && offset !== bytes) throw sourceIssue(stage, 'tail')
        if (offset !== bytes) sourceCheck('INTEGRITY_FAILED')
        return out.close()
      }
      offset += step.value.byteLength
      if (offset > bytes) {
        await reader.cancel().catch(() => {})
        if (resumed) throw sourceIssue(stage, 'tail')
        sourceCheck('INTEGRITY_FAILED')
      }
      out.enqueue(step.value)
    },
    cancel() { stopped = true; return reader.cancel().catch(() => {}) },
  }, { highWaterMark: 0 })
}

export async function checkByte(res, signal, fail = invalid) {
  if (!res.body) fail('empty')
  let bytes = 0
  for await (const chunk of sourceBody(res)) {
    if (signal?.aborted) reject('ABORTED')
    bytes += chunk.byteLength
    if (bytes > 1) fail('long')
  }
  if (signal?.aborted) reject('ABORTED')
  if (bytes !== 1) fail('empty')
}

// Nothing from preflight is spliced into the object. Only an authorized
// open() can issue the pinned full GET and optional tail.
export function wholeObject(ctx, target, kind, meta) {
  // A single response is the original. Its digest is computed by the local
  // writer; neither the URL nor this selection fingerprint proves identity.
  return downloadObject(ctx, target, kind, meta, undefined, false)
}

export function pinnedObject(ctx, target, kind, meta, proof) {
  if (!meta.etag) reject('INTEGRITY_FAILED')
  return downloadObject(ctx, target, kind, meta, proof, true)
}

function downloadObject(ctx, target, kind, meta, proof, conditional) {
  const headers = { ...ctx.headers }, version = digest([target.href, meta])
  return { bytes: meta.bytes, version, canResume: !!proof, async open(signal, resume) {
    const stage = kind === 'video' ? 'transfer' : kind
    const get = Range => exchange(ctx, target, { signal, stage, media: true,
      headers: { ...headers, ...(conditional && { 'If-Match': meta.etag }), ...(Range && { Range }) } })
    const body = await get()
    try {
      const current = pinnedHeaders(body, kind, 'media', { expectedBytes: meta.bytes }, !conditional)
      if (current.bytes !== meta.bytes && !conditional) throw Object.assign(
        new Error(`原件传输：字节数与预期的 ${meta.bytes} 字节不符，请重新解析后重试。`), { code: 'INTEGRITY_FAILED' })
      if (!body.body || current.bytes !== meta.bytes || meta.mime && current.mime !== meta.mime ||
          conditional && current.etag !== meta.etag || meta.weakTag && current.weakTag && current.weakTag !== meta.weakTag) reject('VERSION_CHANGED')
      // Keep the metered stream: a declared span alone is not proof of bytes.
      const input = conditional ? resumeBody(body, kind, proof, resume, get) : body.body
      if (body.status === 206 || input !== body.body) return mediaResponse(body, input, {
        'content-length': String(meta.bytes), 'content-type': current.mime, ...(current.etag && { etag: current.etag }),
      })
      return body
    } catch (error) { await discard(body); throw error }
  } }
}

export async function pin(ctx, raw, kind, expectedBytes) {
  let url = address(raw, ctx.allowed), range = false, pending
  const headers = { ...ctx.headers }
  for (let n = 0; n <= 5; ++n) {
    const res = await exchange(ctx, url, { method: range ? 'GET' : 'HEAD',
      headers: range ? { ...headers, Range: 'bytes=0-0', ...(pending?.etag && { 'If-Match': pending.etag }) } : headers })
    try {
      if (redirects.has(res.status)) {
        if (range || !ctx.redirect || !res.headers.get('location')) reject('SOURCE_MISMATCH')
        let next
        try { next = new URL(res.headers.get('location'), url) } catch { throw sourceIssue('pin', 'redirect', { item: ctx.item }) }
        url = address(next.href, ctx.allowed)
        continue
      }
      if (!range && [405,501].includes(res.status)) { range = true; continue }
      // A server ignoring the one-byte range has not granted a metadata
      // response. Do not consume the body or promote it to an approved file.
      const meta = preflightHeaders(res, kind, { method: range ? 'GET' : 'HEAD', allowMissingTag: true })
      // A successful HEAD may omit length. The only permitted repair is
      // the already-authorized single byte, pinned to that exact entity.
      if (!range && !meta.bytes) { pending = meta; range = true; continue }
      if (pending && (pending.etag && meta.etag !== pending.etag || meta.mime !== pending.mime ||
          pending.weakTag && meta.weakTag && pending.weakTag !== meta.weakTag)) reject('VERSION_CHANGED')
      if (expectedBytes && meta.bytes !== expectedBytes) reject('INTEGRITY_FAILED')
      if (range) await checkByte(res, ctx.signal)
      if (!meta.etag) return wholeObject(ctx, url, kind, meta)
      const proof = resumePin(res, kind, meta.bytes, range ? 'probe' : 'head')
      return pinnedObject(ctx, url, kind, meta, proof)
    } finally { await discard(res) }
  }
  reject('SOURCE_MISMATCH')
}

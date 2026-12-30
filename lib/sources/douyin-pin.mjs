import { address, checkByte, discard, exchange, pinnedObject, preflightHeaders, resumePin, wholeObject } from './transport.mjs'
import { pinIssue } from './request.mjs'

export const dyMedia = name => /^(?:[a-z0-9-]+\.)+(?:douyinvod|douyinpic|douyin|iesdouyin|snssdk|amemv|bytecdn|byteimg|pstatp|zjcdn|ixigua|bytedance|douyincdn|douyinvodpic)\.com$/.test(name)
export function isDouyinPlay(url) {
  try { return /\/aweme\/v1\/play(?:wm)?\/?$/.test(new URL(url).pathname) }
  catch { return false }
}

// The original may exceed the listed transcodes or be rotated. Both edges
// must meet the highest declared floor; absent dimensions are not evidence.
export function douyinFloor(video) {
  const floor = {}
  const include = row => {
    const w = Number(row?.width), h = Number(row?.height)
    if (![w,h].every(n => Number.isSafeInteger(n) && n > 0)) return
    floor.minEdge = Math.max(floor.minEdge || 0, Math.min(w,h))
    floor.minLongEdge = Math.max(floor.minLongEdge || 0, Math.max(w,h))
  }
  include(video)
  for (const row of video.bit_rate ?? []) include(row?.play_addr)
  return floor
}

// Alternate encodes are not mirrors of the original. Reject known aliases
// even when a provider redirects straight to an opaque, signed CDN URL.
export function originalSpec(video, original, high, expectedBytes) {
  const selected = new URL(original), alternatives = new Set()
  const exclude = value => {
    if (typeof value !== 'string') return
    try { alternatives.add(new URL(value).href) } catch { /* invalid aliases cannot be followed */ }
  }
  exclude(high)
  const list = values => Array.isArray(values) ? values : []
  if (video.play_addr.url_list[0] !== original) list(video.play_addr.url_list).forEach(exclude)
  for (const row of list(video.bit_rate)) list(row?.play_addr?.url_list).forEach(exclude)
  alternatives.delete(selected.href)
  return { play:true, videoId:selected.searchParams.get('video_id') || video.vid, alternatives, expectedBytes }
}

// Keep the resolved CDN and its validator out of the preview, receipt and
// history. The private row survives decoration and only the exact frozen
// selection can use it. Neither a matching URL nor a format ID alone suffices.
const originals = new WeakMap()
export function bindDouyinOriginal(videos, object) {
  const { id, url } = videos.find(v => isOriginal(v.id))
  originals.set(videos, { id, url, object })
}
const isOriginal = id => /^dy:(?:orig:\d+|file)$/.test(id)
export function selectDouyinOriginal(info, video) {
  if (!isOriginal(video.id)) return
  const row = originals.get(info.videos)
  if (!row) return
  if (row.id !== video.id || row.url !== video.url || row.object.bytes !== video.bytes) throw pinIssue('address')
  originals.set(video, row)
}
export function savedDouyinOriginal(video) {
  if (!isOriginal(video.id)) return
  const row = originals.get(video)
  if (!row) throw pinIssue('address')
  return row.object
}

function nextTarget(location, url, spec, fail) {
  if (!location || /[\x00-\x20\x7f\\#]/.test(location)) fail('location')
  let next
  try { next = address(new URL(location, url).href, dyMedia) } catch { fail('location') }
  const p = next.searchParams, play = isDouyinPlay(next)
  if (spec.alternatives?.has(next.href) || /\/playwm\/?$/.test(next.pathname)) fail('rendition')
  if (play && (!spec.play || !p.has('ratio') || spec.videoId && !p.has('video_id'))) fail('rendition')
  if (p.getAll('ratio').length > 1 || p.has('ratio') && p.get('ratio') !== (spec.play ? 'default' : spec.ratio)) fail('rendition')
  if (p.getAll('video_id').length > 1 || p.has('video_id') && p.get('video_id') !== spec.videoId) fail('rendition')
  if ([...p.keys()].some(k => /^(ratio|video_id)$/i.test(k) && k !== k.toLowerCase())) fail('rendition')
  return next
}

// Both consumers use the downloader's one-byte GET and the exact resulting
// address. A save job must outlive its probe; observation keeps its own
// revocable grant in ctx.signal. Neither consumer inherits a visitor cookie.
export async function pinDouyinVideo(ctx, value, spec, probeSignal = ctx.signal) {
  let url = address(value, dyMedia)
  const headers = { 'User-Agent':ctx.headers['User-Agent'], Referer:'https://www.douyin.com/' }
  const transfer = { headers, denied:ctx.denied, fetchImpl:ctx.fetchImpl, signal:ctx.signal }
  // A unique file with a provider byte count can go straight to one complete
  // response. No synthetic ratio, request for a validator, or resumable proof.
  if (!spec.play && spec.expectedBytes) return wholeObject(transfer, url, 'video', { bytes:spec.expectedBytes })
  const probe = { ...transfer, signal:probeSignal }
  const signal = AbortSignal.timeout(40000), seen = new Set()
  for (let n = 0; n < 6; n++) {
    const detail = { method:'GET' }
    const fail = field => { throw pinIssue(field, detail) }
    seen.add(url.href)
    let res
    try {
      res = await exchange(probe, url, { signal, headers: { ...headers, Range:'bytes=0-0' } })
    } catch (error) {
      if (error.code === 'SOURCE_MISMATCH') throw pinIssue('address', { ...detail, status:error.status })
      fail(error)
    }
    try {
      detail.status = res.status
      const h = res.headers
      if (h.has('www-authenticate') || h.has('proxy-authenticate')) fail('challenge')
      if (h.has('retry-after')) fail('retry')
      if (h.has('allow') && !h.get('allow').split(',').some(v => v.trim() === 'GET')) fail('disallowed')
      if ([301,302,303,307,308].includes(res.status)) {
        url = nextTarget(h.get('location'), url, spec, fail)
        if (ctx.denied?.(url.href)) fail('blocked')
        if (n === 5 || seen.has(url.href)) fail('limit')
        continue
      }
      const meta = preflightHeaders(res, 'video', { method:'GET', allowMissingTag:true, allowGaps:true, fail })
      if (spec.expectedBytes && meta.bytes !== spec.expectedBytes) fail('declared')
      if (res.status === 206) {
        try { await checkByte(res, probeSignal, fail) }
        catch (error) {
          if (error.code === 'SOURCE_UNAVAILABLE') fail(error)
          throw error
        }
      }
      // Range ignored: use only the validated length and cancel the body.
      // A weak or absent tag cannot be used for If-Match or tail recovery.
      if (!meta.etag) return wholeObject(transfer, url, 'video', meta)
      const proof = res.status === 206 && resumePin(res, 'video', meta.bytes, 'probe')
      return pinnedObject(transfer, url, 'video', meta, proof)
    } finally { await discard(res) }
  }
  throw pinIssue('limit')
}

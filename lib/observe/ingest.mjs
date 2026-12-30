/** One transaction, one edition. Only the store's successful commit makes data addressable. */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { sourceGateway } from '../sources/index.mjs'
import { edition } from '../sources/manifest.mjs'
import { publicFetch } from '../sources/transport.mjs'
import { requestDetail, sourceBody, sourceCheck } from '../sources/request.mjs'
import { inspectMedia } from './visual.mjs'
import { rasterLayout } from './planes.mjs'
import { MediaError } from './clock.mjs'
import { prepareText } from './text.mjs'
import { collectEmbedded } from './embedded.mjs'
import { analyzeEdition } from './atlas.mjs'
import { openCeiling, scratch, stagingTime } from './resources.mjs'

const MiB = 1024 ** 2
const requestLimit = 300
export const METADATA_LIMIT = 64 * MiB
export function fail(code) { throw Object.assign(new Error(code), { code }) }
const positive = n => Number.isSafeInteger(n) && n > 0
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Limit decoded response bodies, including failed sidecars. Never store headers or URLs.
function meteredFetch(fetchImpl, budget, counts) {
  return async (...args) => {
    if (++budget.requests > requestLimit) sourceCheck('BUDGET_EXCEEDED')
    if (counts && !budget.transferring) counts.preflightRequests++
    const res = await fetchImpl(...args)
    if (!res.body) return res
    const part = budget.transferring ? 'media' : 'metadata'
    const body = res.body.pipeThrough(new TransformStream({ transform(bytes, stream) {
      budget[part] -= bytes.byteLength
      if (budget[part] < 0) sourceCheck('BUDGET_EXCEEDED')
      stream.enqueue(bytes)
    } }))
    return { body, headers: res.headers, status: res.status, url: res.url, redirected: res.redirected, ok: res.ok }
  }
}

export async function resolvePlan(source, { signal, session, attachments, config, inbox, sources = sourceGateway(), counts, onWork,
  fetchImpl = globalThis.fetch, genericFetch = publicFetch }) {
  const budget = { metadata: METADATA_LIMIT, media: 0, requests: 0, transferring: false }
  if (counts) counts.preflightRequests = 0
  const { plan, remote } = await sources.resolve(source, { signal, session, attachments, inbox, config, onWork,
    fetchImpl: meteredFetch(fetchImpl, budget, counts), publicFetch: meteredFetch(genericFetch, budget, counts) })
  signal.throwIfAborted()
  if (budget.metadata < 0) fail('BUDGET_EXCEEDED')
  if (!plan.version || !plan.sourceId || !plan.items?.length || plan.items.length > 100) fail('SOURCE_MISMATCH')
  let bytes = 0
  for (const item of plan.items) {
    if (item.audioState === 'unknown' || item.audioState === 'separate' && !item.audio || !item.object) fail('MISSING_REQUIRED')
    for (const res of [item.object, item.audio].filter(Boolean)) {
      if (!positive(res.bytes)) fail('INTEGRITY_FAILED')
      if (item.kind === 'image' && res.bytes > 64 * MiB) fail('MEDIA_LIMIT')
      if (res.bytes > Number.MAX_SAFE_INTEGER - scratch - bytes) fail('INTEGRITY_FAILED')
      bytes += res.bytes
    }
  }
  if (plan.cover && (!positive(plan.cover.bytes) || plan.cover.bytes > 16 * MiB || plan.cover.bytes > Number.MAX_SAFE_INTEGER - scratch - bytes)) {
    ;(plan.missing ??= []).push('cover:limited')
    delete plan.cover
  }
  if (plan.cover) bytes += plan.cover.bytes
  const manifest = edition(plan, 'observe')
  budget.media = bytes
  budget.transferring = true
  const canResume = remote === true && plan.items.some(item => item.object.canResume === true || item.audio?.canResume === true)
  return { plan, remote, canResume, manifest, bytes, missing: [...manifest.missing], budget, text: prepareText(plan) }
}

async function transfer(resource, file, options) {
  const idle = new AbortController()
  const signal = AbortSignal.any([options.signal, idle.signal])
  const timer = setTimeout(() => idle.abort(), 120_000).unref()
  let hash
  try {
    hash = await copyOriginal(resource, file, signal, options.checkpoint, timer, options.resume)
    signal.throwIfAborted()
  } catch (error) {
    if (idle.signal.aborted) fail('OPEN_TIMEOUT')
    if (options.resume) idle.abort() // stop any outstanding tail request on downstream failure
    throw error
  } finally { clearTimeout(timer) }
  return { file, size: resource.bytes, hash }
}

// No transport, handles or credentials are provided to the local reader.
async function inspect(original, kind, { signal, ffprobe }, item) {
  try {
    const meta = await inspectMedia(original.file, { signal, ffprobe, kind, verifyInRaster: kind === 'video' })
    if (meta.bytes !== original.size || (kind !== 'image' && !(meta.duration > 0))) fail('INTEGRITY_FAILED')
    return { ...original, meta }
  } catch (error) {
    throw Object.assign(new MediaError(error?.code ?? 'INTEGRITY_FAILED', error?.diagnostic, 'OBJECT'), { item })
  }
}

async function copyOriginal(resource, file, signal, checkpoint, timer, resume) {
  signal.throwIfAborted()
  const res = await resource.open(signal, resource.canResume === true ? resume : undefined)
  const length = res.headers.get('content-length')
  if (res.status !== 200 || res.redirected || !res.body || res.headers.has('content-range') ||
    (res.headers.get('content-encoding') || 'identity').toLowerCase() !== 'identity' ||
    length !== null && Number(length) !== resource.bytes) {
    await res.body?.cancel().catch(() => {})
    fail('INTEGRITY_FAILED')
  }
  let size = 0, acknowledged = 0
  const digest = createHash('sha256')
  const output = createWriteStream(file, { flags: 'wx', mode: 0o600 })
  async function progress() {
    const written = output.bytesWritten - acknowledged
    if (written > 0) {
      acknowledged += written
      await checkpoint(written)
    }
  }
  const meter = new Transform({ transform(bytes, _, done) {
    timer.refresh()
    size += bytes.length
    if (size > resource.bytes) return done(Object.assign(new Error('length'), { code: 'INTEGRITY_FAILED' }))
    digest.update(bytes)
    if (output.bytesWritten - acknowledged < 32 * MiB) return done(null, bytes)
    progress().then(() => done(null, bytes), done)
  } })
  await pipeline(Readable.fromWeb(sourceBody(res)), meter, output, { signal })
  await progress()
  const hash = digest.digest('hex')
  if (size !== resource.bytes || acknowledged !== size || resource.sha256 && hash !== resource.sha256) fail('INTEGRITY_FAILED')
  return hash
}

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value) && !ArrayBuffer.isView(value)) {
    for (const child of Array.isArray(value) ? value : Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

// A strong HTTP validator only pins bytes. It cannot prove the CDN served
// the representation that the authenticated manifest described.
function verifyRepresentation(src, meta, sound, item, missing) {
  const claimed = src.expected
  if (!claimed) return
  const reject = () => { throw Object.assign(new Error('Representation mismatch'), { code: 'QUALITY_UNVERIFIED', item }) }
  if ((claimed.codec != null && claimed.codec !== meta.videoCodec) || (claimed.hdr != null && claimed.hdr !== meta.hdr) ||
    (claimed.depth != null && (meta.videoDepth ?? rasterLayout(meta).depth) !== +claimed.depth)) reject()
  const { count, cadence, num, den } = meta.videoClock
  // Ignore a shortened final sample. An average over a VFR track is not
  // evidence of its nominal rate. Its fastest measured cadence is a bound.
  if (claimed.fps != null && count > 1) {
    const [min, max] = cadence
    const ticks = den / (num * claimed.fps), tolerance = Math.max(ticks * 0.002, 0.51)
    if (min > ticks + tolerance || max < ticks - tolerance) reject()
    if (min < ticks - tolerance || max > ticks + tolerance) missing.push('video:variable-cadence')
  } else if (claimed.fps != null) missing.push('video:cadence-unverified')
  const a = claimed.audio
  if (a && (!sound || (a.codec != null && sound.audioCodec !== a.codec) || (a.channels != null && sound.channels !== +a.channels) ||
    (a.rate != null && sound.sampleRate !== +a.rate) || (a.depth != null && sound.audioDepth !== +a.depth))) reject()
}

export async function ingest(prepared, task, decoders, { resume = false } = {}) {
  const timeout = new AbortController()
  const signal = AbortSignal.any([task.signal, timeout.signal])
  const started = performance.now()
  const delay = stagingTime(prepared.bytes, prepared.remote)
  let timer = setTimeout(() => timeout.abort(), delay).unref()
  try {
    return await buildEdition(prepared, task, decoders, signal, resume === true && prepared.canResume === true, () => {
      clearTimeout(timer)
      const remaining = openCeiling - (performance.now() - started)
      if (remaining <= 0) fail('OPEN_TIMEOUT')
      timer = setTimeout(() => timeout.abort(), remaining).unref()
    })
  } catch (error) {
    if (timeout.signal.aborted) fail('OPEN_TIMEOUT')
    throw error
  } finally { clearTimeout(timer) }
}

async function buildEdition(prepared, task, decoders, signal, approved, staged) {
  const { plan, budget, bytes, missing, text } = prepared
  const { dir, progress, reserve } = task
  await reserve(bytes + scratch)
  // A single claim for the entire approval, not one per item or track.
  const resume = approved ? remaining => {
    if (!approved || signal.aborted) return false
    if (budget.requests >= requestLimit || budget.media < remaining) sourceCheck('BUDGET_EXCEEDED')
    approved = false
    return true
  } : undefined
  const options = { ...decoders, signal, checkpoint: task.checkpoint }
  const transferOptions = { ...options, resume }
  const items = [], originals = []
  const begin = performance.now()
  progress('FETCHING')
  for (const [i, src] of plan.items.entries()) {
    const main = await transfer(src.object, join(dir, `object-${i}`), transferOptions).catch(error => {
      if (requestDetail(error)) throw Object.assign(error, { item: i + 1 })
      throw Object.assign(new Error('Media object unavailable'), { code: error?.code, item: i + 1 })
    })
    // Preserve the distinct side-track failure contract of the original gateway.
    const audio = src.audio && await transfer(src.audio, join(dir, `audio-${i}`), transferOptions)
    originals.push({ main, audio })
  }
  let cover
  if (plan.cover) {
    try { cover = await transfer(plan.cover, join(dir, 'cover'), options) }
    catch (error) {
      signal.throwIfAborted()
      if (['SPACE_LIMIT', 'STORAGE_UNAVAILABLE', 'ENOSPC', 'EDQUOT'].includes(error.code)) throw error
      missing.push('cover:failed')
    }
  }
  signal.throwIfAborted()
  if (budget.media < 0) fail('BUDGET_EXCEEDED')
  staged()
  const fetched = performance.now()
  progress('INSPECTING')
  for (const [i, src] of plan.items.entries()) {
    const main = await inspect(originals[i].main, src.kind, options, i + 1)
    const { meta } = main
    const clock = meta.videoClock
    if (clock) {
      const bytes = (clock.points?.byteLength ?? 128 * clock.runs.length) + clock.keys.length * 8
      task.holdIndex(bytes)(bytes)
    }
    if (src.width && (src.width !== meta.sourceWidth || src.height !== meta.sourceHeight) ||
        src.minEdge && Math.min(meta.sourceWidth, meta.sourceHeight) < src.minEdge ||
        src.minLongEdge && Math.max(meta.sourceWidth, meta.sourceHeight) < src.minLongEdge ||
        src.codec && src.codec !== meta.videoCodec) {
      throw Object.assign(new Error('Media dimensions changed'), { code: 'QUALITY_UNVERIFIED', item: i + 1 })
    }
    if (src.duration && Math.abs(meta.duration - src.duration) > Math.min(1, 0.15 + src.duration * 0.01)) fail('SOURCE_MISMATCH')
    if (src.audioState === 'embedded' && !meta.hasAudio || src.audioState === 'absent' && meta.hasAudio || meta.hasAudio && src.audio) fail('SOURCE_MISMATCH')
    const audio = src.audio && await inspect(originals[i].audio, 'audio', options, i + 1)
    verifyRepresentation(src, meta, audio?.meta ?? (meta.hasAudio ? meta : undefined), i + 1, missing)
    if (audio && src.audioOffset == null && Math.abs(audio.meta.duration - meta.duration) > 1) fail('SOURCE_MISMATCH')
    if (audio && src.audioOffset != null && (src.audioOffset >= meta.duration || src.audioOffset + audio.meta.duration <= 0)) fail('SOURCE_MISMATCH')
    items.push({ item: i + 1, kind: src.kind, main, audio, quality: src.quality,
      audioState: audio ? 'separate' : meta.hasAudio ? 'embedded' : 'absent',
      audioOffset: audio ? src.audioOffset : meta.hasAudio ? 0 : undefined })
  }
  if (cover) {
    try { cover = await inspect(cover, 'image', options) }
    catch { signal.throwIfAborted(); cover = undefined; missing.push('cover:failed') }
  }
  signal.throwIfAborted()
  progress('VERIFYING')
  if (items.length !== plan.items.length) fail('MISSING_REQUIRED')
  const excluded = new Set()
  for (const row of text.rows) {
    if (row.start == null) continue
    const end = items[row.item - 1]?.main.meta.duration
    if (!end || row.start >= end || row.end > end) excluded.add(row.track ?? row.field)
  }
  // Quarantine the whole suspect side track, not just its impossible cue.
  if (excluded.size) {
    for (const id of excluded) missing.push(`${id}:time-unverified`)
    text.rows = text.rows.filter(row => !excluded.has(row.track ?? row.field))
  }
  const tracks = (plan.captions ?? []).filter(t => !excluded.has(t.id))
  // Optional in-container text never consumes sidecar IDs or removes verified
  // sidecars. Assemble through the same masking and aggregate budget checks.
  const embedded = await collectEmbedded(items, plan, options)
  missing.push(...embedded.missing)
  if (embedded.captions.length || embedded.chapters.length) {
    const chapters = excluded.has('chapters') ? [] : plan.chapters ?? []
    const combined = [...tracks, ...embedded.captions]
    try {
      const merged = prepareText({ ...plan, chapters: [...chapters, ...embedded.chapters], captions: combined })
      const byId = new Map(embedded.captions.map(t => [t.id, t]))
      for (const row of merged.rows) {
        const t = byId.get(row.track)
        if (t) Object.assign(row, { source: 'embedded', stream: t.stream, codec: t.codec })
        else if (row.field === 'chapters' && +row.ref.slice(1) > chapters.length) row.source = 'embedded'
      }
      text.rows = merged.rows
      tracks.push(...embedded.captions)
      for (const field of ['chapters', 'captions']) if (embedded[field].length) {
        const index = missing.indexOf(`${field}:not-provided`)
        if (index !== -1) missing.splice(index, 1)
      }
    } catch (error) {
      if (error?.code !== 'TEXT_LIMIT') throw error
      missing.push('embedded-text:limited')
    }
  }
  const captions = tracks.map(({ id, lang, kind, item, events, source, stream, codec }) =>
    ({ id, lang, kind, item, count: events.length, ...(source === 'embedded' && { source, stream, codec }) }))
  await verifyEdition({ items, cover }, signal)
  const version = fingerprint([prepared.manifest?.version ?? plan.version, items.map(v => [v.main.hash, v.audio?.hash, v.audioOffset]), cover?.hash, text, captions])
  const verified = performance.now()
  if (items.some(item => item.kind !== 'image')) {
    progress('ANALYZING')
    await analyzeEdition(items, text, { ff: options.ff, signal, holdIndex: task.holdIndex })
    // Recheck the original after decoding, before publishing the map and
    // originals together. A mutated item must invalidate the whole edition.
    for (const item of items) if (item.analysis) {
      await verifyObject(item.main, signal)
      if (item.audio) await verifyObject(item.audio, signal)
    }
    await verifyEdition({ items, cover }, signal)
  }
  signal.throwIfAborted()
  const elapsedMs = { ...prepared.elapsedMs, stage: Math.round(fetched - begin), inspect: Math.round(verified - fetched), analyzeAndVerify: Math.round(performance.now() - verified) }
  return freeze({ version, elapsedMs, platform: plan.platform, origin: plan.origin, locator: prepared.manifest?.locator,
    originLocator: plan.originLocator, selection: prepared.manifest?.selection, manifestVersion: prepared.manifest?.version,
    part: plan.part, published: plan.published, items, cover, text, captions, missing })
}

async function checkFile(object) {
  const st = await lstat(object.file)
  const { meta } = object
  if (!st.isFile() || st.nlink !== 1 || st.size !== object.size || st.mtimeMs !== meta.modified ||
      st.ctimeMs !== meta.changed || st.dev !== meta.dev || st.ino !== meta.ino) fail('INTEGRITY_FAILED')
}

// Check all objects even for text-only reads. Additionally hash every decoded
// object. A changed or replaced file invalidates the edition, never refetch it.
export async function verifyEdition({ items, cover }, signal) {
  signal.throwIfAborted()
  const objects = items.flatMap(p => [p.main, p.audio]).concat(cover).filter(Boolean)
  try { await Promise.all(objects.map(checkFile)) } catch { fail('INTEGRITY_FAILED') }
  signal.throwIfAborted()
}

export async function verifyObject(object, signal) {
  try {
    await checkFile(object)
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(object.file, { signal, highWaterMark: MiB })) digest.update(chunk)
    if (digest.digest('hex') !== object.hash) fail('INTEGRITY_FAILED')
  } catch { signal.throwIfAborted(); fail('INTEGRITY_FAILED') }
}

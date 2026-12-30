import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { diskRoom, memoryRoom, systemMemory, volume } from './resources.mjs'
import { diagnostic, MediaError } from './clock.mjs'
import { createReplay } from './replay.mjs'
import { readIndex, writeIndex } from './cold-index.mjs'
import { editionKey, restoreKey } from './edition-key.mjs'
import { requestDetail } from '../sources/request.mjs'

const DAY = 86_400_000
const MIB = 1024 ** 2
// Transfer buffers, probe tables and worker startup are transient. One base
// allowance per active producer, replaced by the retained index on completion.
const workingSet = 64 * MIB
const stages = new Set(['RESOLVING', 'FETCHING', 'INSPECTING', 'VERIFYING', 'ANALYZING'])
const itemCodes = new Set(['QUALITY_UNVERIFIED', 'INTEGRITY_FAILED', 'MISSING_REQUIRED', 'SOURCE_RESTRICTED'])
// The job label, progress and outcome may all reach notices or durable history.
// Neither an exception's message nor an arbitrary string posing as a code is safe.
const codes = new Set([
  'JOB_CONTROLLER_UNAVAILABLE', 'JOB_OWNER_REGISTRY_UNAVAILABLE', 'JOB_OWNER_NOT_LIVE', 'JOB_LIMIT_REACHED',
  'SPACE_LIMIT', 'STORAGE_UNAVAILABLE', 'INVALID_INPUT', 'ACCESS_DENIED', 'NOT_FOUND', 'CANCELLED', 'INDEX_LIMIT', 'ANALYSIS_FAILED',
  'CLEANUP_PENDING', 'NOT_READY', 'OPERATION_FAILED', 'DELIVERY_LIMIT', 'APPROVAL_CANCELLED',
  ...itemCodes, 'SOURCE_MISMATCH', 'VERSION_CHANGED',
  'UNSUPPORTED_SOURCE', 'UNSUPPORTED_MEDIA', 'TIME_UNVERIFIED', 'NO_DECODER', 'MEDIA_LIMIT',
  'BUDGET_EXCEEDED', 'DOWNLOAD_FAILED', 'SYNC_UNVERIFIED', 'OPEN_TIMEOUT',
  'SOURCE_UNAVAILABLE', 'SOURCE_UNSUPPORTED', 'SOURCE_LIMIT', 'ABORTED', 'MEDIA_TOOL_UNAVAILABLE',
  'APPROVAL_REJECTED', 'APPROVAL_UNAVAILABLE', 'MEDIA_APPROVAL_REQUIRED', 'RECEIVER_CHANGED', 'AMBIGUOUS_ITEM',
  'READ_LIMIT', 'DELIVERY_UNSUPPORTED', 'DELIVERY_FAILED', 'READ_FAILED',
  'INVALID_VIEW', 'INVALID_CURSOR', 'INVALID_REF', 'INVALID_TRACK', 'INVALID_PARAGRAPH', 'INVALID_OFFSET',
  'INVALID_TEXT_QUERY', 'INVALID_TEXT', 'INVALID_CHAPTERS', 'INVALID_CAPTIONS', 'UNSUPPORTED_CAPTIONS', 'TEXT_LIMIT',
  'NO_AUDIO', 'AUDIO_GAP', 'AUDIO_DECODE_FAILED', 'AUDIO_TIMEOUT', 'ASR_ENGINE_MISSING', 'ASR_FAILED',
  'ASR_MODEL_MISSING', 'ASR_MODEL_INVALID', 'ASR_RESULT_INVALID', 'ASR_TIMEOUT', 'OFFLOAD_UNAVAILABLE',
])
const fail = code => Object.assign(new Error('Media operation unavailable'), { code })
const positive = n => Number.isSafeInteger(n) && n > 0
export function safeCode(error, fallback = 'OPERATION_FAILED') {
  try {
    const code = error?.code
    if (code === 'ENOSPC' || code === 'EDQUOT') return 'SPACE_LIMIT'
    if (code === 'CANCELED') return 'CANCELLED'
    if (codes.has(code)) return code
  } catch { /* never expose a foreign exception */ }
  return codes.has(fallback) ? fallback : 'OPERATION_FAILED'
}

export function failureDetail(error, fallback) {
  const code = safeCode(error, fallback)
  let detail = code
  try {
    const local = error instanceof MediaError && diagnostic(error.diagnostic)
    const reason = requestDetail(error)
    if (itemCodes.has(code) || local || reason) {
      const item = error.item
      if (positive(item) && item <= 100) detail += ` item=${item}`
    }
    if (reason) return `${detail} · ${reason}`
    if (local) for (const [key, value] of Object.entries(local)) detail += ` ${key}=${value}`
  } catch { /* fail closed on foreign exceptions or getters */ }
  return detail
}

const analysisPhases = new Set(['INSPECTING', 'VERIFYING', 'ANALYZING'])
function failureFallback(phase, hasArea) {
  if (!hasArea) return 'STORAGE_UNAVAILABLE'
  if (analysisPhases.has(phase)) return 'ANALYSIS_FAILED'
  return 'DOWNLOAD_FAILED'
}
function knownFailureCode(error) {
  try { return codes.has(error?.code) } catch { return false }
}
function elapsedForFailure(initial, phases, phase, now, stageAt, started) {
  const elapsed = { ...initial }
  for (const [key, value] of Object.entries(phases)) {
    if (Number.isSafeInteger(value) && value >= 0) elapsed[key] = (elapsed[key] ?? 0) + value
  }
  const key = ({ START: 'startup', FETCHING: 'stage', INSPECTING: 'inspect', VERIFYING: 'inspect', ANALYZING: 'analyzeAndVerify' })[phase]
  if (key) elapsed[key] = (elapsed[key] ?? 0) + Math.max(0, Math.round(now - stageAt))
  elapsed.job = Math.round(now - started)
  return elapsed
}

const marker = '.vlens-owner'
const runName = /^observe-v1-([1-9]\d{0,9})-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
const privateRoot = info => info.isDirectory() && (process.platform === 'win32' || !(info.mode & 0o022))

// No source, session, job id or public media handle is ever a filesystem key.
// Only a proven-dead process on this host can leave a reclaimable orphan.
function areas(root) {
  const host = hostname()
  async function tag(dir) {
    if (dirname(dir) !== root || !runName.test(basename(dir))) return null
    const [parent, child, physical, actual] = await Promise.all([
      lstat(root), lstat(dir, { bigint: true }), realpath(root), realpath(dir),
    ])
    if (!privateRoot(parent) || !child.isDirectory() || actual !== join(physical, basename(dir))) return null
    return createHash('sha256').update([host, actual, child.dev, child.ino, child.birthtimeNs].join('\0')).digest('hex')
  }
  async function owned({ dir, stamp }) {
    try {
      const expected = await tag(dir)
      if (!expected || (stamp && expected !== stamp)) return false
      const file = join(dir, marker), info = await lstat(file)
      return info.isFile() && info.nlink === 1 && info.size === expected.length && await readFile(file, 'utf8') === expected
    } catch { return false }
  }
  async function create() {
    await mkdir(root, { recursive: true, mode: 0o700 })
    if (!privateRoot(await lstat(root))) throw fail('STORAGE_UNAVAILABLE')
    const dir = join(root, `observe-v1-${process.pid}-${randomUUID()}`)
    await mkdir(dir, { mode: 0o700 })
    try {
      const stamp = await tag(dir)
      if (!stamp) throw fail('STORAGE_UNAVAILABLE')
      await writeFile(join(dir, marker), stamp, { flag: 'wx', mode: 0o600 })
      return { dir, stamp }
    } catch (err) {
      await rmdir(dir).catch(() => {}) // only if still empty; no proof for recursive deletion
      throw err
    }
  }
  async function remove(area) {
    if (!await owned(area)) return false
    try {
      // Do not let a failed recursive removal strand an unidentifiable
      // original (e.g. a Windows decoder has yet to close the file). This
      // store creates flat regular files only. Fail closed on other content.
      const names = await readdir(area.dir, { withFileTypes: true })
      for (const entry of names) {
        if (entry.name === marker) continue
        if (!entry.isFile() || !await owned(area)) return false
        await rm(join(area.dir, entry.name))
      }
      if (!await owned(area) || (await readdir(area.dir)).length !== 1) return false
      await rm(join(area.dir, marker))
      await rmdir(area.dir)
      return true
    } catch { return false }
  }
  async function orphans() {
    let retained = 0
    try {
      if (!privateRoot(await lstat(root))) return 1
      for (const entry of await readdir(root, { withFileTypes: true })) {
        const pid = Number(runName.exec(entry.name)?.[1])
        if (!entry.isDirectory() || !pid || pid === process.pid || pid > 0x7fffffff) continue
        try { process.kill(pid, 0); continue } catch (e) {
          if (e.code !== 'ESRCH') { retained++; continue }
        }
        if (!await remove({ dir: join(root, entry.name) })) retained++
      }
    } catch (e) { if (e.code !== 'ENOENT') retained++ }
    return retained
  }
  return { create, owned, remove, orphans }
}

// DSH retains settled jobs until owner disposal. Don't retain the producer's
// closure (credentials, source plans), snapshot or workspace in its hooks.
function jobHooks(rec, done) {
  done.then(() => { rec = null })
  return { cancel() { if (rec && !rec.mediaId) rec.stop.abort() }, done }
}

/** One instance per private root. Only the producer may write original files;
 * reserve() covers its entire peak, including scratch space. No restart replay. */
export function createStore({ root, lifetime, ttlMs = DAY, maxBytes = Number.MAX_SAFE_INTEGER, maxJobs = 2,
  measureVolume = volume, measureMemory = systemMemory }) {
  if (typeof root !== 'string' || !isAbsolute(root) || /^[\\/]{2}/.test(root) || dirname(resolve(root)) === resolve(root) ||
      !(lifetime instanceof AbortSignal) || ![ttlMs, maxBytes, maxJobs].every(positive)) throw fail('INVALID_INPUT')
  const disk = areas(resolve(root))
  const records = new Map(), media = new Map(), failures = new Map()
  const replay = createReplay(() => available().index)
  let used = 0, unwritten = 0, indexed = 0, inflight = 0, active = 0, disposed = false, scan
  let checking = Promise.resolve()

  // Serialize the statfs + debit, not the transfers. Take the outstanding
  // snapshot BEFORE statfs: releases and acknowledged writes during the call
  // can only make this check conservative, never grant the same bytes twice.
  function checkDisk(dir, signal, bytes, rec) {
    const check = checking.then(async () => {
      signal.throwIfAborted()
      const pending = unwritten
      let space
      try { space = diskRoom(await measureVolume(dir, !rec)) } catch { throw fail('STORAGE_UNAVAILABLE') }
      signal.throwIfAborted()
      if (bytes > maxBytes - used || BigInt(pending) + BigInt(bytes) > space.room) throw fail('SPACE_LIMIT')
      if (rec && bytes) {
        used += bytes
        unwritten += bytes
        rec.bytes += bytes
        rec.pending += bytes
      }
      return space.margin
    })
    checking = check.catch(() => {})
    return check
  }
  function available(needed = 0, quoting = false) {
    try {
      const memory = measureMemory()
      // A quota estimate must not shrink the maximum allowed analysis because
      // of evictable data. Recheck the live capacity before a real reservation.
      if (quoting) return memoryRoom(memory, indexed, inflight)
      const room = memoryRoom(memory, indexed + replay.bytes, inflight)
      if (room.index >= needed || !replay.bytes) return room
      replay.clear() // a required index has priority over optional reuse
      return memoryRoom(memory, indexed, inflight)
    } catch { throw fail('INDEX_LIMIT') }
  }
  async function quote(bytes, signal) {
    if (!positive(bytes)) throw fail('INVALID_INPUT')
    const margin = await checkDisk(root, signal, bytes)
    const { peak, index } = available(0, true)
    const indexLimit = Math.floor(Math.min(peak - workingSet, index) / MIB) * MIB
    if (indexLimit <= 0) throw fail('INDEX_LIMIT')
    return { margin, indexLimit }
  }

  // The writer holds the first lease. Revocation is synchronous, deletion is
  // single-flight and deferred to the last lease; failed removal keeps quota.
  function collect(rec) {
    if (!rec.signal.aborted || rec.leases) return
    return rec.removing ??= (async () => {
      rec.snapshot = undefined
      rec.identity = rec.cold = undefined
      indexed -= rec.indexBytes
      inflight -= rec.inflight
      rec.indexBytes = rec.inflight = 0
      const removed = !rec.area || await disk.remove(rec.area)
      if (removed) {
        used -= rec.bytes
        unwritten -= rec.pending
        records.delete(rec.jobId)
        media.delete(rec.mediaId)
      }
      rec.closed.resolve(removed)
      return removed
    })().finally(() => { rec.removing = undefined })
  }
  function live(rec) {
    if (disposed || lifetime.aborted || rec.revision.aborted || rec.expiresAt <= Date.now()) rec.stop.abort()
    return !rec.signal.aborted
  }
  function authorized(rec, owner, revision) {
    return rec && owner === rec.owner && revision === rec.revision && live(rec)
  }
  async function prune() {
    pruneFailures()
    const work = []
    for (const rec of records.values()) {
      if (!live(rec) && !rec.leases) work.push(collect(rec))
    }
    scan ??= disk.orphans().finally(() => { scan = undefined })
    const [retained, ...removed] = await Promise.all([scan, ...work])
    return { retained: retained + removed.filter(ok => !ok).length }
  }

  function register(jobId, owner, revision, authority) {
    const stop = new AbortController()
    const rec = {
      jobId, owner, revision, stop, signal: AbortSignal.any([revision, stop.signal, ...(authority ? [authority] : [])]),
      bytes: 0, pending: 0, indexBytes: 0, inflight: 0, leases: 1, expiresAt: Date.now() + DAY, closed: Promise.withResolvers(),
    }
    // Acquisition and indexing are part of the 24-hour lease. Neither a slow
    // producer nor a later read may move this absolute deadline forward.
    rec.timer = setTimeout(() => stop.abort(), DAY).unref()
    rec.signal.addEventListener('abort', () => {
      clearTimeout(rec.timer)
      if (rec.mediaId) replay.clear(rec.mediaId)
      collect(rec)
    }, { once: true })
    records.set(jobId, rec)
    active++
    return rec
  }

  async function produce(rec, handle, task, caller, indexLimit, metrics, initialTimings = null) {
    const { signal } = rec
    const started = performance.now()
    let stageAt = started, phase = 'START'
    const initial = {}
    if (initialTimings && typeof initialTimings === 'object') {
      for (const key of ['approval', 'setup', 'preflight']) {
        const n = initialTimings[key]
        if (Number.isSafeInteger(n) && n >= 0) initial[key] = n
      }
    }
    const phaseTimes = {}
    const cancel = () => rec.stop.abort()
    caller?.addEventListener('abort', cancel, { once: true })
    let attempted = false
    async function reserve(bytes) {
      if (attempted || !positive(bytes) || signal.aborted || rec.mediaId) throw fail('INVALID_INPUT')
      attempted = true
      await checkDisk(rec.area.dir, signal, bytes, rec)
      signal.throwIfAborted()
      const { peak, index } = available(1)
      if (peak <= workingSet || !index) throw fail('INDEX_LIMIT')
      rec.inflight += workingSet
      inflight += workingSet
    }
    async function checkpoint(written) {
      signal.throwIfAborted()
      if (rec.mediaId || !positive(written) || written > rec.pending) throw fail('INVALID_INPUT')
      // Only actual writes acknowledged by the filesystem count. Already
      // staged data is reflected by bavail; reserve only the rest of the job.
      rec.pending -= written
      unwritten -= written
      await checkDisk(rec.area.dir, signal, 0, rec)
    }
    function progress(stage) {
      const line = typeof stage === 'string' && stage.toUpperCase()
      if (!signal.aborted && !rec.mediaId && stages.has(line)) {
        if (line !== phase) {
          const previous = ({ START: 'startup', FETCHING: 'stage', INSPECTING: 'inspect', VERIFYING: 'inspect', ANALYZING: 'analyzeAndVerify' })[phase]
          if (previous) phaseTimes[previous] = (phaseTimes[previous] ?? 0) + Math.max(0, Math.round(performance.now() - stageAt))
          phase = line
          stageAt = performance.now()
        }
        handle.updateProgress(line)
      }
    }
    // Typed-array storage is separate from the on-disk original. Shared
    // quota is debited per item and returned on failure or final lease close.
    function holdIndex(bytes, working = 0) {
      signal.throwIfAborted()
      const room = available(bytes)
      if (rec.mediaId || !positive(bytes) || !Number.isSafeInteger(working) || working < 0 ||
        bytes > indexLimit - rec.indexBytes || bytes > room.index || working > room.peak - bytes) throw fail('INDEX_LIMIT')
      rec.indexBytes += bytes
      indexed += bytes
      rec.inflight += bytes + working
      inflight += bytes + working
      // Reserve a per-item upper bound before the worker starts. Convert
      // it to the retained amount synchronously once the buffers arrive.
      let pending = true
      return actual => {
        signal.throwIfAborted()
        if (!pending || rec.mediaId || !positive(actual) || actual > bytes) throw fail('INDEX_LIMIT')
        pending = false
        inflight -= bytes + working
        rec.inflight -= bytes + working
        rec.indexBytes -= bytes - actual
        indexed -= bytes - actual
      }
    }
    try {
      signal.throwIfAborted()
      rec.area = await disk.create()
      signal.throwIfAborted()
      const snapshot = await task({ dir: rec.area.dir, signal, progress, reserve, checkpoint, indexLimit, holdIndex })
      if (!rec.bytes || !snapshot || typeof snapshot !== 'object' || !await disk.owned(rec.area)) throw fail('INTEGRITY_FAILED')
      // Never persist a route, a grant, a source plan or a callback. Only
      // completed media editions have a disk-backed navigation snapshot.
      let indexWrite = 0
      if (snapshot.version && Array.isArray(snapshot.items)) {
        const begin = performance.now()
        rec.identity = editionKey(snapshot)
        rec.cold = await writeIndex(rec.area.dir, snapshot, signal, bytes => checkDisk(rec.area.dir, signal, bytes, rec))
        if (!await disk.owned(rec.area)) throw fail('INTEGRITY_FAILED')
        await checkpoint(rec.cold.bytes)
        indexWrite = Math.round(performance.now() - begin)
        indexed -= rec.indexBytes
        rec.indexBytes = 0
      } else rec.snapshot = snapshot
      // Last authorization check and publication are one synchronous commit.
      if (!live(rec) || caller?.aborted) throw fail('CANCELLED')
      const mediaId = `media-${randomUUID()}`
      unwritten -= rec.pending
      inflight -= rec.inflight
      rec.pending = rec.inflight = 0
      rec.indexLimit = indexLimit
      rec.mediaId = mediaId
      const now = Date.now()
      if (now >= rec.expiresAt) throw fail('CANCELLED')
      if (ttlMs < rec.expiresAt - now) {
        clearTimeout(rec.timer)
        rec.expiresAt = now + ttlMs
        rec.timer = setTimeout(cancel, ttlMs).unref()
      }
      media.set(mediaId, rec)
      const result = { mediaId, ready: true }
      if (metrics) {
        result.elapsedMs = {}
        for (const key of ['approval','setup','preflight','stage','inspect','analyzeAndVerify']) {
          const n = snapshot.elapsedMs?.[key]
          if (Number.isSafeInteger(n) && n >= 0) result.elapsedMs[key] = n
        }
        if (rec.cold) result.elapsedMs.indexWrite = indexWrite
        result.elapsedMs.job = Math.round(performance.now() - started)
      }
      return { status: 'completed', result: JSON.stringify(result) }
    } catch (error) {
      const killed = signal.aborted || caller?.aborted
      cancel()
      if (killed) return { status: 'killed' }
      const now = performance.now()
      const fallback = failureFallback(phase, rec.area)
      const code = safeCode(error, fallback)
      const diagnosticDetail = failureDetail(error, fallback)
      const timing = metrics ? ` · ${phase} ${Math.round(now - stageAt)} ms / 任务 ${Math.round(now - started)} ms` : ''
      if (metrics) {
        const elapsedMs = elapsedForFailure(initial, phaseTimes, phase, now, stageAt, started)
        const summary = Object.freeze({
          jobId: rec.jobId, state: 'failed', phase, code,
          diagnostic: diagnosticDetail, detail: diagnosticDetail, elapsedMs: Object.freeze(elapsedMs),
        })
        failures.set(rec.jobId, {
          owner: rec.owner, revision: rec.revision,
          listed: phase === 'ANALYZING' || !knownFailureCode(error),
          expiresAt: Math.min(rec.expiresAt, Date.now() + DAY), summary,
        })
        while (failures.size > 64) failures.delete(failures.keys().next().value)
      }
      return { status: 'failed', detail: diagnosticDetail + timing }
    } finally {
      caller?.removeEventListener('abort', cancel)
      rec.leases--
      if (signal.aborted) await collect(rec)
      active--
    }
  }

  async function start({ owner, revision, jobs, signal, authority, task, metrics = false, indexLimit = Number.MAX_SAFE_INTEGER, timings = null }) {
    if (typeof owner !== 'string' || !owner || owner !== owner.trim() || owner === 'default') throw fail('JOB_OWNER_NOT_LIVE')
    if (typeof jobs?.start !== 'function') throw fail('JOB_CONTROLLER_UNAVAILABLE')
    if (!(revision instanceof AbortSignal) || typeof task !== 'function' || !positive(indexLimit) ||
        (signal != null && !(signal instanceof AbortSignal)) || (authority != null && !(authority instanceof AbortSignal))) throw fail('INVALID_INPUT')
    const check = () => {
      if (disposed || lifetime.aborted || revision.aborted || signal?.aborted || authority?.aborted) throw fail('CANCELLED')
    }
    check()
    await prune()
    check()
    if (active >= maxJobs) throw fail('JOB_LIMIT_REACHED')
    let rec
    try {
      const jobId = jobs.start({
        owner, kind: 'observe', label: 'DSH-Video-downloader-lens-pro', outputLimitBytes: 1024,
        run(handle) {
          check()
          if (rec || typeof handle.id !== 'string' || !handle.id || records.has(handle.id)) throw fail('JOB_CONTROLLER_UNAVAILABLE')
          rec = register(handle.id, owner, revision, authority)
          return jobHooks(rec, produce(rec, handle, task, signal, indexLimit, metrics, timings))
        },
      })
      if (!rec || rec.jobId !== jobId) throw fail('JOB_CONTROLLER_UNAVAILABLE')
      return { jobId }
    } catch (error) {
      rec?.stop.abort()
      if (rec) await rec.closed.promise
      throw fail(safeCode(error, 'JOB_CONTROLLER_UNAVAILABLE'))
    }
  }

  // Coalesce overlapping readers, but never keep an idle decoded index. A
  // cancelled waiter cannot poison other leases. The last one drops the promise
  // (which otherwise retains its resolution) as well as the reserved bytes.
  async function restore(rec) {
    const bytes = rec.cold.memory
    if (!positive(bytes) || bytes > available(bytes).index) throw fail('INDEX_LIMIT')
    rec.indexBytes = bytes
    indexed += bytes
    inflight += bytes
    try {
      const snapshot = await readIndex(rec.area.dir, rec.cold, rec.signal)
      restoreKey(snapshot, rec.identity)
      return snapshot
    } finally { inflight -= bytes }
  }

  async function withMedia({ owner, revision, id, signal }, read) {
    const rec = records.get(id) ?? media.get(id)
    if (!authorized(rec, owner, revision)) throw fail('NOT_FOUND')
    if (!rec.mediaId) throw fail('NOT_READY')
    const check = () => {
      if (!live(rec)) throw fail('NOT_FOUND')
      if (signal?.aborted) throw fail('CANCELLED')
    }
    rec.leases++
    let page, delivered = false
    try {
      check()
      if (!await disk.owned(rec.area)) rec.stop.abort()
      check()
      let snapshot = rec.snapshot
      if (rec.cold) {
        try { snapshot = await (rec.loading ??= restore(rec)) }
        catch (error) {
          check()
          if (error.code === 'INTEGRITY_FAILED') rec.stop.abort()
          throw error
        }
        check()
      }
      page = replay.scope({
        mediaId: rec.mediaId, snapshot, dir: rec.area.dir,
        signal: signal ? AbortSignal.any([signal, rec.signal]) : rec.signal,
      }, Math.max(0, rec.indexLimit - rec.indexBytes))
      const result = await page.read(read)
      check()
      delivered = true
      return result
    } catch (error) {
      if (error?.code === 'INTEGRITY_FAILED') throw fail('INTEGRITY_FAILED')
      check()
      if (error instanceof MediaError) throw new MediaError(safeCode(error, 'READ_FAILED'), error.diagnostic)
      throw fail(safeCode(error, 'READ_FAILED'))
    } finally {
      page?.finish(delivered)
      rec.leases--
      if (!rec.leases && rec.cold) {
        rec.loading = undefined
        indexed -= rec.indexBytes
        rec.indexBytes = 0
      }
      if (!rec.leases && rec.signal.aborted) await collect(rec)
    }
  }
  function list({ owner, revision }) {
    const rows = []
    for (const rec of records.values()) {
      if (!authorized(rec, owner, revision)) continue
      const { jobId, mediaId } = rec
      rows.push(mediaId ? { jobId, mediaId, state: 'ready' } : { jobId, state: 'running' })
    }
    return rows
  }
  function pruneFailures() {
    if (disposed || lifetime.aborted) { failures.clear(); return }
    const now = Date.now()
    for (const [jobId, entry] of failures) {
      if (entry.revision.aborted || entry.expiresAt <= now) failures.delete(jobId)
    }
  }
  function failureSummaries({ owner, revision }, listedOnly = false) {
    pruneFailures()
    const rows = []
    for (const entry of failures.values()) {
      if (entry.owner !== owner || entry.revision !== revision) continue
      if (listedOnly && !entry.listed) continue
      rows.push({ ...entry.summary, elapsedMs: { ...entry.summary.elapsedMs } })
    }
    return rows
  }
  async function release({ owner, revision, id }) {
    const rec = media.get(id)
    if (!authorized(rec, owner, revision)) return
    rec.stop.abort()
    // Only the first still-authorized release may report a retained directory.
    // Unknown, expired, already released and foreign handles are indistinguishable.
    if (!await rec.closed.promise && !revision.aborted && !disposed && !lifetime.aborted) throw fail('CLEANUP_PENDING')
  }
  async function dispose() {
    disposed = true
    clearInterval(timer)
    lifetime.removeEventListener('abort', dispose)
    failures.clear()
    const pending = [scan]
    for (const rec of records.values()) {
      rec.stop.abort()
      pending.push(rec.closed.promise)
    }
    await Promise.all(pending)
  }
  const timer = setInterval(prune, 60 * 60 * 1000).unref()
  if (lifetime.aborted) void dispose()
  else {
    lifetime.addEventListener('abort', dispose, { once: true })
    void prune()
  }
  return { quote, start, withMedia, list, failures: failureSummaries, release, dispose, prune }
}

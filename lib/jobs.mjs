/** Shared by all transfer engines. Never retain source URLs, headers or request payloads here. */
import { randomUUID } from 'node:crypto'
import { sealOutputs } from './sources/saved.mjs'

const jobs = new Map()
const finished = []
const MAX_FINISHED = 50
const RETENTION = 24 * 60 * 60 * 1000
// Only the ordered membership and settled rows are stable. Never cache a running
// row: engines can change nested progress, errors or notes without a notification.
let revision

// Evict in completion order: a long-running transfer must still be queryable when it finishes.
function prune() {
  const cutoff = Date.now() - RETENTION
  while (finished.length && (finished.length > MAX_FINISHED || finished[0].endedAt <= cutoff)) {
    jobs.delete(finished.shift().id)
    revision = undefined
  }
}

export function createJob(title, dir, controller) {
  prune()
  const job = {
    id: randomUUID(), title, dir, controller, status: 'running', partial: false,
    startedAt: Date.now(), endedAt: null, error: null, items: [],
  }
  jobs.set(job.id, job)
  revision = undefined
  return job
}

/** Internal handle. Only publicJob() crosses the host boundary. */
export function getJob(id) {
  prune()
  return jobs.get(id)
}

function errorSummary(value) {
  if (!value) return null
  return String(value)
    .replace(/(?:https?|socks[45]h?):\/\/[^\s]+/gi, '[URL]')
    .replace(/(?:cookie|authorization)\s*:[^\r\n]*/gi, '[已隐藏]')
    .slice(0, 1024)
}

export function publicJob(job) {
  const { id, title, dir, status, partial, error, startedAt, endedAt } = job
  return {
    id, title, dir, status, partial, error: errorSummary(error), startedAt, endedAt,
    items: job.items.map(({ kind, label, status, file, error, note, parts = [] }) => ({
      kind, label, status, file, error: errorSummary(error), ...(note ? { note } : {}),
      parts: parts.map(({ name, received, total }) => ({ name, received, total })),
    })),
  }
}

export function pollJobs(known) {
  prune()
  revision ??= randomUUID()
  const rows = [...jobs.values()].reverse()
  return known === revision
    ? { revision, active: rows.filter(job => job.status === 'running').map(publicJob) }
    : { revision, jobs: rows.map(publicJob) }
}

export function listJobs() {
  return pollJobs().jobs
}

/** Acknowledge cancellation immediately; the owner settles after I/O and cleanup have stopped. */
export function cancelJob(id) {
  const job = getJob(id)
  if (job?.status === 'canceled') return true
  if (job?.status !== 'running' || !job.controller?.abort) return false
  if (!job.controller.signal?.aborted) job.controller.abort()
  return true
}

export function cancelAllJobs() {
  for (const job of jobs.values()) if (job.status === 'running') cancelJob(job.id)
}

function finish(job, canceled, failure, notify) {
  if (job.status !== 'running') return job
  const reason = canceled ? '已取消' : failure || '下载未完成'
  for (const item of job.items) {
    if (item.status === 'done') continue
    if (item.status !== 'error') item.error = reason
    item.status = 'error'
    item.error = errorSummary(item.error)
  }
  const succeeded = job.items.filter(item => item.status === 'done').length
  job.partial = succeeded > 0 && (succeeded < job.items.length || Boolean(failure) || canceled)
  // 已提交的成品不可回滚；后续步骤抛错也属于部分成功，不能整单重试。
  job.status = canceled ? 'canceled' : succeeded ? 'done' : 'error'
  const fallback = job.items.length ? '下载失败' : '没有勾选任何项目'
  job.error = canceled ? reason : errorSummary(failure || (succeeded ? null : job.items[0]?.error || job.error || fallback))
  job.endedAt = Date.now()
  finished.push(job)
  revision = undefined
  prune()
  notify?.()
  return job
}

export function settleJob(job, notify) {
  return finish(job, job.controller?.signal?.aborted, null, notify)
}

export function failJob(job, signal, error, notify) {
  return finish(job, signal?.aborted || job.controller?.signal?.aborted, error?.message || String(error || '下载失败'), notify)
}

/** Start background work without letting a detached UI callback interrupt I/O. */
export function startJob(title, dir, onUpdate, run, afterTransfer) {
  const controller = new AbortController()
  const { signal } = controller
  const job = createJob(title, dir, controller)
  const notify = () => {
    try { onUpdate?.(publicJob(job)) } catch { /* detached UI */ }
  }
  const addItem = (kind, label) => {
    signal.throwIfAborted()
    const item = { kind, label, status: 'working', file: null, error: null, parts: [] }
    job.items.push(item)
    notify()
    signal.throwIfAborted()
    return item
  }
  const track = (item, name) => {
    const part = { name, received: 0, total: 0 }
    item.parts.push(part)
    return (received, total) => {
      part.received = received
      part.total = total || 0
      notify()
    }
  }
  Promise.resolve().then(() => run({ job, signal, notify, addItem, track }))
    // Settle only after the optional persistent receipt has been attempted. Keep
    // the callback outside jobs/publicJob, including during partial failures.
    .finally(() => afterTransfer?.(job, signal))
    // Missing proof prevents reuse but must never turn a committed save into a failed download.
    .then(() => signal.aborted ? undefined : sealOutputs(job).catch(() => {}))
    .then(() => settleJob(job, notify), error => failJob(job, signal, error, notify))
  return publicJob(job)
}

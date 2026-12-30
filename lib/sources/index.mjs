import { randomUUID } from 'node:crypto'
import { getJob } from '../jobs.mjs'
import { planBili } from './bili.mjs'
import { attachmentPlan, inboxPlan } from './local.mjs'
import { planDouyin, planXhs } from './native.mjs'
import { planSaved, sealed } from './saved.mjs'
import { extraction, planExtraction } from './extracted.mjs'
import { sourceType, routes, candidates, details, reject, digest } from './manifest.mjs'

const identity = session => session?.[Symbol.for('cordis.original')] ?? session
const own = (session, access) => session && access && !access.aborted && typeof session.id === 'string' && session.id && session.id !== 'default'
const ticketTTL = 300000

// Only a duplicate-work key. Never evidence of identity, authority or version.
export function workKey(url) {
  // Canonical aliases are only for suppressing retries; don't conflate P1
  // and P2, or use this lossy comparison for choosing or authorizing bytes.
  const base = url.split(/[?#]/, 1)[0]
  if (routes.douyin.match.test(base)) {
    const id = /\/(?:video|slides|note)\/(\d+)\/?$/.exec(base)?.[1]
    return digest(['douyin', id ?? base.replace(/\/$/, '')])
  }
  if (routes.xhs.match.test(base)) {
    const id = /\/(?:explore|discovery\/item)\/([a-fA-F0-9]{24})\/?$/.exec(base)?.[1]
    return digest(['xhs', id?.toLowerCase() ?? base.replace(/\/$/, '')])
  }
  return digest(url.replace(/\/(?=\?|$)/, ''))
}

// Only these adapters can make an approved plan. Being a download engine, a
// page URL, a path or a job id by itself grants no observation authority.
const adapters = {
  bilibili: planBili, douyin: planDouyin, xhs: planXhs,
  inbox: (source, o) => inboxPlan(source, o.inbox, o.signal),
  attachment: (source, o) => attachmentPlan(source, o.session, o.attachments, o.signal),
  download: (_, o, record) => planSaved(record.job, record.manifest, o.signal),
  ytdlp: (_, o, proof) => planExtraction(proof, o),
  browser: (_, o, proof) => planExtraction(proof, o),
}

export function sourceGateway({ probe, revision, lifetime } = {}) {
  const tickets = new Map(), downloads = new WeakMap()
  function drop(key) {
    const row = tickets.get(key)
    if (!row) return
    clearTimeout(row.timer)
    row.access.removeEventListener('abort', row.remove)
    tickets.delete(key)
  }
  lifetime?.addEventListener('abort', () => { for (const key of tickets.keys()) drop(key) }, { once: true })
  function disposeSession(session) {
    for (const [key, row] of tickets) if (row.owner === identity(session)) drop(key)
    if (session) downloads.delete(identity(session))
  }
  function offer(p, url, session, access) {
    if (!own(session, access) || !p.info || access !== revision() || lifetime.aborted) return
    let proof
    const platform = p.info.source
    try {
      const a = candidates(p.info), data = details(p.info)
      if (a.platform === 'douyin' && data?.aweme_id === a.sourceId && sourceType(url) === 'douyin') proof = { id: a.sourceId, item: data }
      else if (a.platform === 'xhs' && data && sourceType(url) === 'xhs') proof = { id: a.sourceId, note: data }
      else if (['ytdlp','browser'].includes(a.platform)) proof = extraction(p.info, url)
      else return
      if (Buffer.byteLength(JSON.stringify(proof)) > 4 * 1024 * 1024) return
      proof = structuredClone(proof)
    } catch { return }
    while (tickets.size >= 16) drop(tickets.keys().next().value)
    const key = `probe:${randomUUID()}`, remove = () => drop(key)
    tickets.set(key, { owner: identity(session), access, proof, platform, originKey: workKey(url), expires: Date.now() + ticketTTL,
      timer: setTimeout(remove, ticketTTL).unref(), remove })
    access.addEventListener('abort', remove, { once: true })
    return key
  }
  function remember(id, session, access, manifest) {
    if (!own(session, access) || lifetime.aborted || access !== revision()) return
    const job = getJob(id), owner = identity(session)
    if (!job) return
    if (!downloads.has(owner)) downloads.set(owner, new WeakMap())
    downloads.get(owner).set(job, { access, manifest })
  }
  function saved(id, session) {
    const job = getJob(id), data = downloads.get(identity(session))?.get(job)
    return data && !lifetime.aborted && !data.access.aborted && data.access === revision() && sealed(job) ? { job, manifest: data.manifest } : null
  }
  function lookup(source, session, claim = false) {
    const type = sourceType(source)
    if (type === 'probe') {
      const row = tickets.get(source)
      if (!row || row.claimed || row.owner !== identity(session) || row.access.aborted || row.access !== revision() || row.expires <= Date.now()) reject('NOT_FOUND')
      if (claim) row.claimed = true
      return { type, platform: row.platform, hosts: row.proof.hosts?.slice(), originKey: row.originKey,
        ...(row.platform === 'douyin' && { workId: row.proof.id }), ...(claim && { proof: row.proof }) }
    }
    if (type === 'download') {
      const record = saved(source.slice(9), session)
      if (!record) reject('NOT_FOUND')
      return { type, platform: type, ...(claim && { proof: record }) }
    }
    return { type, platform: type }
  }
  async function resolve(source, opts) {
    // Reserve before the first await. A rejected first approval does not consume
    // the ticket, but a failed or simultaneous resolution must never replay it.
    const { type, platform, proof } = lookup(source, opts.session, true)
    const generic = ['ytdlp','browser'].includes(platform)
    try {
      const plan = await adapters[platform](source, generic ? { ...opts, fetchImpl: opts.publicFetch } : opts, proof)
      if (plan.platform !== platform) reject('SOURCE_MISMATCH')
      if (type === 'probe') {
        const row = tickets.get(source)
        if (!row || row.access.aborted || row.access !== revision() || row.expires <= Date.now()) reject('NOT_FOUND')
      }
      return { plan, remote: routes[type].remote }
    } finally { if (type === 'probe') drop(source) }
  }
  return { probe, resolve, lookup, offer, remember, saved, disposeSession }
}

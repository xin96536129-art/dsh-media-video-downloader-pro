import { randomUUID, createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'

// Keep a bounded number of independent filesystem operations in flight. On
// failure, stop dispatch and drain the rest before releasing a transaction.
export async function eachFile(entries, visit) {
  const iterator = entries[Symbol.iterator]()
  let stopped = false
  async function worker() {
    try {
      while (!stopped) {
        const item = iterator.next()
        if (item.done) return
        await visit(item.value)
      }
    } catch (err) { stopped = true; throw err }
  }
  const results = await Promise.allSettled(Array.from({ length: 8 }, worker))
  const error = results.find(r => r.status === 'rejected')
  if (error) throw error.reason
}

/** Serialize short read-modify-write transactions, never the actual media work. */
export function serial() {
  let last = Promise.resolve()
  return task => {
    const next = last.then(task)
    last = next.catch(() => {})
    return next
  }
}

export async function atomicWrite(file, text, beforeCommit) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, text, { mode: 0o600, flag: 'wx' })
    beforeCommit?.()
    await rename(tmp, file)
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}

export async function readJson(file, empty) {
  try {
    const data = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch (e) {
    if (e.code === 'ENOENT') return empty
  }
  throw new Error('本地 JSON 文件损坏或无法读取，请检查文件权限或恢复备份；原文件已保留')
}

export function isWithin(root, file) {
  if (!root || !file) return false
  const dir = resolve(root), path = resolve(file)
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep)
}

export async function contained(root, file) {
  if (!isWithin(root, file)) return false
  try { return isWithin(await realpath(root), await realpath(file)) } catch { return false }
}

// Keep existing plain session IDs readable. A dot namespace cannot collide with a plain ID.
function stateKey(id) {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(id) ? id : '.' + createHash('sha256').update(id).digest('hex')
}

export function evidenceStore(stateDir, workRoot) {
  const root = resolve(workRoot)
  // The OS temp root is shared by different DSH homes. Bind the marker to this
  // state directory and run ID without storing a local path in the work folder.
  const scope = resolve(stateDir)
  const marker = dir => join(dir, '.vlens-owner')
  const ownerTag = dir => createHash('sha256').update(scope).update('\0').update(basename(dir)).digest('hex')
  const fileOf = key => join(stateDir, `state-${stateKey(key)}.json`)
  const transaction = serial()
  const busy = new Map()
  const files = async () => {
    try {
      return (await readdir(stateDir, { withFileTypes: true }))
        .filter(d => d.isFile() && /^state-.*\.json$/.test(d.name)).map(d => join(stateDir, d.name))
    } catch (err) { if (err.code === 'ENOENT') return []; throw err }
  }
  async function load(file) {
    const state = await readJson(file, { videos: {} })
    if (!state.videos || typeof state.videos !== 'object' || Array.isArray(state.videos)) throw new Error('理解记录格式不正确')
    return state
  }
  const save = (file, data) => Object.keys(data.videos).length
    ? atomicWrite(file, JSON.stringify(data)) : rm(file, { force: true })

  // No site-provided key in a filesystem path. Non-committed runs are rolled back on failure.
  async function begin() {
    const id = 'vlens-' + randomUUID()
    const dir = join(root, id)
    await mkdir(root, { recursive: true })
    await mkdir(dir, { mode: 0o700 })
    try {
      await writeFile(marker(dir), ownerTag(dir), { flag: 'wx', mode: 0o600 })
    } catch (err) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      throw err
    }
    const owner = Symbol()
    busy.set(dir, owner)
    return { id, dir, async release() {
      if (busy.get(dir) !== owner) return
      busy.delete(dir)
      if (await belongsToStore(dir)) await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    } }
  }
  function add(key, entry) {
    return transaction(async () => {
      const file = fileOf(key), state = await load(file)
      state.videos[entry.id] = entry
      await save(file, state)
      busy.delete(entry.workDir)
    })
  }
  async function dirInfo(dir) {
    if (typeof dir !== 'string' || dirname(resolve(dir)) !== root || resolve(dir) === root) return null
    const info = await lstat(dir).catch(() => null)
    return info?.isDirectory() && await contained(root, dir) ? info : null
  }
  async function belongsToStore(dir, { recorded = false, cutoff } = {}) {
    const info = await dirInfo(dir)
    if (!info || (cutoff && info.mtimeMs >= cutoff)) return false
    const file = marker(dir)
    let tag
    // Only an explicit legacy record permits a missing marker. A foreign,
    // unreadable, malformed or symlinked marker never grants ownership.
    try { tag = await lstat(file) } catch (err) { return recorded && err.code === 'ENOENT' }
    const expected = ownerTag(dir)
    return tag.isFile() && tag.size === expected.length && (await readFile(file, 'utf8').catch(() => null)) === expected
  }
  function matchesRecord(id, dir) {
    // Previous releases used <platform>-<id>, newer ones a fresh vlens-UUID.
    return typeof dir === 'string' && basename(dir) === id && /^(?:vlens|stream|bilibili|douyin|xhs|generic|ytdlp|browser|youtube|xiaohongshu|tiktok)-.+$/i.test(id)
  }
  // A zoom lease updates the record inside the same transaction as lookup; cleanup skips it.
  function acquire(key, id) {
    return transaction(async () => {
      const file = fileOf(key), state = await load(file)
      const rec = Object.hasOwn(state.videos, id) && state.videos[id]
      if (!rec || !matchesRecord(id, rec.workDir) || !await belongsToStore(rec.workDir, { recorded: true })) return null
      const dir = resolve(rec.workDir)
      if (busy.has(dir)) throw new Error('这条记录正在处理，请稍后重试')
      rec.lastAccess = new Date().toISOString()
      await save(file, state)
      const owner = Symbol()
      busy.set(dir, owner)
      return { rec, release: () => { if (busy.get(dir) === owner) busy.delete(dir) } }
    })
  }
  // Resolve all surviving references before deleting anything: old versions shared folders.
  function cleanup(key, keep, hours) {
    return transaction(async () => {
      const cutoff = hours > 0 ? Date.now() - hours * 3600000 : 0
      const manual = key ? fileOf(key) : null
      const result = { manual: 0, entries: 0, orphans: 0 }
      if (!manual && !cutoff) return result
      const retained = new Set(), remove = new Set()
      const records = await Promise.all((await files()).map(async file => [file, await load(file)]))
      if (manual && keep && !records.some(([file, state]) => file === manual && Object.hasOwn(state.videos, keep))) {
        throw new Error('找不到指定保留的记录，本次未清理')
      }
      for (const [file, state] of records) {
        let dirty = false
        for (const [id, record] of Object.entries(state.videos)) {
          const path = record?.workDir
          const dir = typeof path === 'string' && path ? resolve(path) : null
          const requested = file === manual && keep !== id
          const expired = cutoff && !keep && Date.parse(record?.lastAccess || record?.createdAt) < cutoff
          const recent = expired && !requested && (await dirInfo(dir))?.mtimeMs >= cutoff
          if (busy.has(dir) || !requested && (!expired || recent)) {
            if (dir) retained.add(dir)
            continue
          }
          if (matchesRecord(id, dir)) remove.add(dir)
          delete state.videos[id]
          dirty = true
          result[requested ? 'manual' : 'entries']++
        }
        if (dirty || !Object.keys(state.videos).length) await save(file, state)
      }
      for (const dir of remove) {
        if (!retained.has(dir) && await belongsToStore(dir, { recorded: true })) await rm(dir, { recursive: true, force: true })
      }
      if (cutoff && !keep) {
        const dirs = await readdir(root, { withFileTypes: true }).catch(e => { if (e.code !== 'ENOENT') throw e; return [] })
        for (const d of dirs) {
          // Unknown old directories may belong to the user even when VLENS_WORK_DIR is set.
          if (!d.isDirectory() || !/^vlens-[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(d.name)) continue
          const dir = join(root, d.name)
          if (busy.has(dir) || retained.has(dir)) continue
          if (await belongsToStore(dir, { cutoff })) {
            await rm(dir, { recursive: true, force: true }); result.orphans++
          }
        }
      }
      return result
    })
  }
  return { begin, add, acquire, cleanup, list: async key => Object.values((await load(fileOf(key))).videos) }
}

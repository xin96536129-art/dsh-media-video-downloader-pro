import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { safeText } from './protocol.mjs'
import { eachFile } from './storage.mjs'
import { windowsPrivacy } from './windows-privacy.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const digest = /^[a-f0-9]{64}$/
const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const queues = new Map()
const protections = new Map()
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path
class LedgerError extends Error {}
function check(ok, message = '下载记录损坏或不可用') {
  if (!ok) throw new LedgerError(message)
}

// No user-supplied path is used as a storage key. Reject Windows device paths,
// drive-relative names and alternate data streams before any filesystem call.
function location(root, file) {
  const error = '请选择当前下载目录内的普通文件，不能使用链接或越界路径'
  check(typeof root === 'string' && isAbsolute(root) && typeof file === 'string' && file, error)
  for (const p of [root, file]) {
    check(!/^[\\/]{2}|\0/.test(p) && !p.replace(/^[a-z]:[\\/]/i, '').includes(':'), error)
    if (process.platform === 'win32') {
      check(!p.split(/[\\/]/).some(part => /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)|[ .]$/i.test(part) && part !== '.'), error)
    }
  }
  root = resolve(root)
  const path = resolve(root, file), rel = relative(root, path)
  check(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`), error)
  return { root, path, rel, name: basename(path) }
}

export const scanIdentity = Symbol('download scan identity')
export function stamp(st) {
  check(st.isFile() && st.nlink === 1n && st.size > 0n, '文件为空、不是普通文件或包含链接')
  return [st.dev, st.ino, st.birthtimeNs, st.ctimeNs, st.mtimeNs, st.size].join(':')
}

async function checkParents(root, folder) {
  check(!relative(root, await realpath(root)), '不能通过链接访问文件')
  if (folder === root) return
  let parent = root
  for (const part of relative(root, folder).split(sep)) {
    parent = join(parent, part)
    check((await lstat(parent)).isDirectory(), '不能通过链接访问文件')
  }
}

async function inspect({ root, path }, parents) {
  // Siblings in a single listing share their directory check, never a leaf
  // identity. Writes, hashing and removal always check the full chain afresh.
  const folder = dirname(path)
  if (parents && !parents.has(folder)) parents.set(folder, checkParents(root, folder))
  await (parents?.get(folder) ?? checkParents(root, folder))
  const st = await lstat(path, { bigint: true })
  const version = stamp(st)
  check(!relative(path, await realpath(path)), '不能通过链接访问文件')
  return { stamp: version, size: Number(st.size), mtime: st.mtime.toISOString() }
}

async function hashFile(loc, signal) {
  const before = await inspect(loc)
  const file = await open(loc.path, flags)
  try {
    const verify = async () => check(stamp(await file.stat({ bigint: true })) === before.stamp &&
      (await inspect(loc)).stamp === before.stamp, '文件在校验时发生变化，请重试')
    await verify()
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({ autoClose: false, signal, highWaterMark: 512 * 1024 })) hash.update(chunk)
    await verify()
    return { ...loc, ...before, sha256: hash.digest('hex') }
  } finally { await file.close() }
}

// One atomic file per receipt; concurrent downloads do not rewrite a shared
// snapshot. Serialize commits across ledger instances, not the media reads.
export function createLedger(dir, validator) {
  check(typeof dir === 'string' && isAbsolute(dir), '下载记录目录无效')
  const parent = resolve(dir)
  dir = join(parent, 'records-v1')
  const key = process.platform === 'win32' ? dir.toLowerCase() : dir
  async function prepare() {
    await mkdir(parent, { recursive: true, mode: 0o700 })
    check(!relative(parent, await realpath(parent)), '下载记录目录不能使用链接')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const st = await lstat(dir, { bigint: true })
    check(st.isDirectory() && !relative(dir, await realpath(dir)), '下载记录目录不能使用链接')
    const identity = `${st.dev}:${st.ino}:${st.birthtimeNs}`
    if (protections.get(key)?.identity !== identity) {
      const ready = process.platform === 'win32' ? windowsPrivacy('restrict', Buffer.from(dir)) : chmod(dir, 0o700)
      protections.set(key, { identity, ready })
      ready.catch(() => { if (protections.get(key)?.ready === ready) protections.delete(key) })
    }
    await protections.get(key).ready
  }
  async function run(fn, signal) {
    try {
      signal?.throwIfAborted()
      validator ??= (await import('./origin.mjs')).validOrigin
      await prepare()
      return await fn()
    } catch (err) {
      signal?.throwIfAborted()
      if (err instanceof LedgerError || !err.code) throw err
      throw new LedgerError('无法访问下载记录或文件，请检查路径和权限')
    }
  }
  function commit(fn) {
    const next = (queues.get(key) ?? Promise.resolve()).then(fn)
    const done = next.catch(() => {}).finally(() => { if (queues.get(key) === done) queues.delete(key) })
    queues.set(key, done)
    return next
  }
  function filename(id) {
    check(typeof id === 'string' && uuid.test(id), '下载记录编号无效')
    return join(dir, `${id}.json`)
  }
  async function read(id) {
    const path = filename(id)
    let file
    try {
      const st = await lstat(path, { bigint: true })
      const version = stamp(st)
      check(st.size <= 65536n && !relative(path, await realpath(path)))
      file = await open(path, flags)
      check(stamp(await file.stat({ bigint: true })) === version && !relative(path, await realpath(path)))
      const entry = JSON.parse(await file.readFile('utf8'))
      check(entry.id === id && typeof entry.stamp === 'string' &&
        (entry.origin === null ? !entry.hidden : validator(entry.origin) && digest.test(entry.sha256)))
      const loc = location(entry.root, entry.path)
      check(entry.path === loc.path && entry.root === loc.root && typeof entry.mtime === 'string' && Number.isSafeInteger(entry.size))
      return { ...entry, ...loc }
    } catch (err) {
      throw new LedgerError(err.code === 'ENOENT' ? '下载记录不存在或已移除' : '下载记录损坏或不可用')
    } finally { await file?.close() }
  }
  async function write(entry, guard, verify = true) {
    const data = JSON.stringify(entry)
    check(Buffer.byteLength(data) <= 65536, '下载记录过长')
    const tmp = join(dir, `.${randomUUID()}.tmp`)
    const file = await open(tmp, 'wx', 0o600)
    try {
      try { await file.writeFile(data); await file.sync() } finally { await file.close() }
      if (verify) check((await inspect(entry)).stamp === entry.stamp, '文件发生变化，请重试')
      guard?.()
      await rename(tmp, filename(entry.id))
      return entry
    } catch (err) { await unlink(tmp).catch(() => {}); throw err }
  }
  async function absent(entry, root = entry.root, parents) {
    // Recheck containment from the current folder, even when it is an ancestor
    // of the original folder. A matching basename is never sufficient.
    try { return (await inspect(location(root,entry.path), parents)).stamp !== entry.stamp } catch { return true }
  }
  // A directory scan must not resurrect a forgotten download. Keep only a
  // one-way identity for that file, not the path, title or original link.
  const marker = (entry, path = pathKey(entry.path)) => 'omit-' + createHash('sha256').update(JSON.stringify([path, entry.stamp])).digest('hex')
  const markers = entry => [...new Set([marker(entry), marker(entry,entry.path)])] // RC10 used literal casing
  async function dismissed(entry, names) {
    if (!names.size) return false
    if (markers(entry).some(name=>names.has(name))) return true
    if (process.platform !== 'win32') return false
    const physical = await realpath(entry.path).catch(() => null)
    return !!physical && !relative(physical,entry.path) && names.has(marker(entry,physical))
  }
  // Address the provisional row directly, even if a scan finishes while a
  // transfer is still hashing. Never merge on title or path alone.
  function archiveId(media) {
    const hex = marker(media).slice(5,37)
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
  }
  const exists = path => lstat(path).then(() => true, err => {
    if (err.code !== 'ENOENT') throw err
    return false
  })
  async function archive(media, guard) {
    const id = archiveId(media)
    for (const name of markers(media)) if (await exists(join(dir,name))) return
    if (await exists(filename(id))) {
      const current = await read(id)
      check(!relative(current.path, media.path) && current.stamp === media.stamp, expired)
      return current
    }
    return write({ ...media, id, origin:null, indexed:true }, guard)
  }
  async function bind(entry, guard) {
    const id = archiveId(entry)
    const scanned = await exists(filename(id)) && await read(id)
    const merge = scanned?.indexed && !scanned.origin && !relative(scanned.path,entry.path) && scanned.stamp === entry.stamp
    if (!entry.id) {
      for (const name of markers(entry)) check(!await exists(join(dir,name)), '下载记录已移除')
      entry.id = merge ? id : randomUUID()
    }
    const result = await write(entry, guard)
    // An explicit relink or a re-fetch keeps the original receipt ID.
    if (merge && id !== entry.id) await unlink(filename(id))
    return result
  }
  const views = new Map()
  function ticket(row, snapshot) {
    const rowId = randomUUID()
    views.set(rowId, snapshot)
    if (views.size > 5000) views.delete(views.keys().next().value)
    return { ...row, rowId }
  }
  const expired = '列表已变化，请刷新后重新选择'
  function view(rowId, root) {
    const item = views.get(rowId)
    check(item && item.root === root, expired)
    return item
  }
  async function forget(entry, guard) {
    guard()
    const fh = await open(join(dir, marker(entry)), 'wx', 0o600).catch(err => {
      if (err.code !== 'EEXIST') throw err
    })
    await fh?.close()
    if (entry.id) { guard(); await unlink(filename(entry.id)) }
  }
  return {
    rowKey: (rowId, root) => { const item = view(rowId, root); return item.id || item.path },
    remove: (rowId, root, target, guard, recycle) => run(() => commit(async () => {
      const snapshot = view(rowId, root)
      const { id, missing } = snapshot
      const entry = id ? await read(id) : snapshot
      if (id) check(snapshot.version === JSON.stringify(entry), expired)
      else {
        check(entry.stamp && (await inspect(entry)).stamp === entry.stamp, expired)
        // The scan can race a download receipt or a failed recycle whose
        // outcome was unknown. Never create a second row from an old ticket.
        const names = await readdir(dir)
        check(await dismissed(entry,new Set(names)) === Boolean(snapshot.unrecorded), expired)
        if (snapshot.unrecorded) check(target === 'file', expired)
        for (const name of names) {
          if (!name.endsWith('.json') || !uuid.test(name.slice(0,-5))) continue
          const current = await read(name.slice(0,-5))
          check(relative(current.path,entry.path) || current.stamp !== entry.stamp, expired)
        }
      }
      guard()
      if (target === 'both' || target === 'records') check(id, expired)
      if (target === 'file' || target === 'both') {
        check(!missing && !await absent(entry, root), expired)
        // A legacy scan result has no receipt. Persist its display information
        // before recycling so this action never also removes its history row.
        const staged = !id && !snapshot.unrecorded && await write({ ...location(root, entry.path), ...await inspect(entry),
          stamp: entry.stamp, id: randomUUID(), origin: null }, guard)
        try {
          guard()
          const folder = await realpath(root), path = await realpath(entry.path)
          check(!relative(root,folder) && !relative(entry.path,path),expired)
          guard()
          const result = await recycle({ root:folder, path, stamp: entry.stamp, guard })
          check(result?.recycled === true, '未确认回收成功，请刷新列表检查文件')
        } catch (err) {
          // An unavailable recycle bin must not produce duplicate legacy rows on retry.
          if (staged && !await absent(staged)) await unlink(filename(staged.id))
          throw err
        }
      }
      // A combined request must never forget the only recovery route before
      // the OS has acknowledged recycling. Preserve the receipt on failure.
      if (target === 'both' || target === 'records') {
        try { await forget(entry, guard) } catch (err) {
          if (target === 'both') throw new LedgerError('本机文件已回收，但记录未能删除，请刷新后重试')
          throw err
        }
      } else if (target === 'source' && entry.origin && !entry.hidden) {
        const { id, root, path, stamp, size, mtime } = entry
        await write({ id, root, path, stamp, size, mtime, origin: null }, guard, false)
      } else if (target === 'download' && !entry.hidden && entry.origin) {
        await write({ ...entry, hidden:true }, guard, false)
      } else if (target !== 'file') {
        check(target === 'download' && !entry.hidden || target === 'source' && entry.hidden && entry.origin, expired)
        await forget(entry, guard)
      }
      for (const [key, value] of views) {
        if (id ? value.id === id : value.path === entry.path && value.stamp === entry.stamp) views.delete(key)
      }
      return true
    })),
    get: id => run(() => read(id)),
    archive: ({root,file}) => run(async () => {
      const loc = location(root,file)
      const media = { ...loc, ...await inspect(loc) }
      return commit(() => archive(media))
    }),
    missing: (id, root) => run(async () => absent(await read(id), root)),
    save: ({ origin, file, root, sha256, title, id, signal }) => run(async () => {
      const source = structuredClone(origin)
      check(validator(source), '来源链接或下载规格无效')
      const media = await hashFile(location(root, file), signal)
      check(sha256 === undefined || sha256 === media.sha256, '文件摘要不一致')
      return commit(async () => {
        const old = id === undefined ? null : await read(id)
        check(!old || isDeepStrictEqual(old.origin, source), '重新下载来源或规格与原记录不符')
        const warning = old && old.sha256 !== media.sha256 ? '重新下载的文件与原文件摘要不同，已更新记录' : old?.warning
        return bind({ id: old?.id, origin: source, title: safeText(title ?? old?.title), ...media,
          ...(old?.hidden && { hidden:true }),
          ...(warning && { warning }) }, () => signal?.throwIfAborted())
      })
    }, signal),
    relink: (id, path, root, guard) => run(async () => {
      const old = await read(id)
      check(old.origin, '来源记录已删除')
      const media = await hashFile(location(root, path))
      check(media.sha256 === old.sha256, '文件摘要与原记录不一致，无法重新关联')
      return commit(async () => {
        const entry = await read(id)
        check(entry.stamp === old.stamp && entry.path === old.path, '下载记录已变化，请刷新后重试')
        check(entry.origin, '来源记录已删除')
        return bind({ ...entry, ...media }, guard)
      })
    }),
    list: ({ root, items, offset = 0, limit = 100, sources = false, local = false, retained = false, guard }) => run(() => commit(async () => {
      guard?.()
      let warning = items.warning || ''
      const files = new Map(items.map(item => [resolve(item.path), item]))
      const scanned = new Set([...files.keys()].map(pathKey))
      let hasRetained = false
      const claimed = new Set()
      const rows = []
      const parents = new Map()
      async function merge(name) {
        if (!name.endsWith('.json') || !uuid.test(name.slice(0, -5))) return
        guard?.()
        let entry
        try { entry = await read(name.slice(0, -5)) } catch { warning = '部分下载记录无法读取，请检查存储权限'; return }
        display(entry, await absent(entry, root, parents))
      }
      function display(entry, missing) {
        const { id, path, rel, size, mtime, origin } = entry
        const key = pathKey(path)
        const reason = missing && scanned.has(key) ? '原路径的文件已变化或无法核验，未自动关联' :
          missing && relative(root, entry.root) ? '原文件不在当前下载目录中' : ''
        const warning = [reason, entry.warning].filter(Boolean).join('；')
        const row = { name: entry.name, path, rel:missing ? rel : relative(root,path), size, mtime }
        if (entry.hidden) hasRetained = true
        if (local && (missing || claimed.has(key))) return
        if (!missing) claimed.add(key)
        if (!local && (retained ? !entry.hidden : sources ? !origin : entry.hidden)) return
        rows.push({ ...row, ...(origin ? { recordId:id, sourceUrl:origin.url } : { downloadOnly:true, downloadId:id }), missing,
          ...(entry.hidden && { hidden:true }), ...(warning && { warning }),
          snapshot:{ id, root, missing, entry } })
      }
      const names = await readdir(dir)
      await eachFile(names, merge)
      const omitted = new Set(names.filter(n => n.startsWith('omit-')))
      await eachFile(files, async ([path, file]) => {
        if (claimed.has(pathKey(path))) return
        const snapshot = { root, path }
        if (Object.hasOwn(file, scanIdentity)) {
          snapshot.stamp = file[scanIdentity]
          if (await dismissed(snapshot,omitted)) {
            if (local) rows.push({ ...file, unrecorded:true, snapshot:{ ...snapshot, unrecorded:true } })
            return
          }
          guard?.()
          try {
            check(snapshot.stamp)
            const loc = location(root,path)
            const media = { ...loc, ...await inspect(loc, parents) }
            check(media.stamp === snapshot.stamp, expired)
            const entry = await archive(media, guard)
            if (entry) display(entry, false)
          } catch {
            guard?.()
            warning = '部分文件未能建档，请检查文件和权限并刷新；建档前删除文件将无法保留记录'
            if (local) rows.push({ ...file, unsafe:true, warning, snapshot:{root,path} })
          }
          return
        }
        try {
          const current = await inspect(location(root,path))
          if ((file.size == null || file.size === current.size) && (!file.mtime || file.mtime === current.mtime)) snapshot.stamp = current.stamp
        } catch { /* not eligible for deletion */ }
        if (!sources && !retained && !markers(snapshot).some(name=>omitted.has(name))) rows.push({ ...file, snapshot })
      })
      rows.sort((a, b) => b.mtime.localeCompare(a.mtime) || a.path.localeCompare(b.path) ||
        (a.recordId ?? a.downloadId ?? '').localeCompare(b.recordId ?? b.downloadId ?? ''))
      guard?.()
      const page = rows.slice(offset, offset + limit).map(({snapshot,...row}) => {
        const {entry, ...selection} = snapshot
        if (entry) selection.version = JSON.stringify(entry)
        return ticket(row,selection)
      })
      return { items: page, more: rows.length > offset + limit,
        ...(hasRetained && {hasRetained}), ...(warning && {warning}) }
    })),
  }
}

import { open, lstat, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { Readable } from 'node:stream'
import { dirname, isAbsolute, resolve } from 'node:path'
import { digest, reject } from './manifest.mjs'
import { response } from './local.mjs'

// Record identity at completion, not on the first request to observe. A file
// selected later by path, a symlink/hardlink or a replaced output is not it.
// Receipts disappear with the job. No URLs, credentials or new sidecar files.
const receipts = new WeakMap()
const stamp = st => {
  if (!st.isFile() || st.nlink !== 1n || st.size <= 0n || st.size > BigInt(Number.MAX_SAFE_INTEGER)) reject('VERSION_CHANGED')
  return digest([st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.birthtimeNs, st.size].map(String))
}

async function check(path) {
  const stat = await lstat(path, { bigint: true })
  if (await realpath(path) !== path) reject('VERSION_CHANGED')
  return { version: stamp(stat), bytes: Number(stat.size) }
}

export async function sealOutputs(job) {
  if (!job.dir || !isAbsolute(job.dir) || /^[\\/]{2}/.test(job.dir) || job.items.some(i => i.status !== 'done')) return
  const files = job.items.filter(i => ['video', 'audio', 'image', 'cover'].includes(i.kind))
  if (!files.length || files.length > 101 || new Set(files.map(f => f.file)).size !== files.length) return
  const selected = []
  for (const { kind, file } of files) {
    if (!file || !isAbsolute(file) || dirname(file) !== resolve(job.dir) || file.slice(2).includes(':')) return
    selected.push({ kind, file, ...await check(file) })
  }
  if (selected.some(f => f.kind !== 'cover')) receipts.set(job, selected)
}

export const sealed = job => job?.status === 'done' && !job.partial && receipts.has(job)

function pinned(saved) {
  const { file, bytes, version } = saved
  return { bytes, version, async open(signal) {
    // Allocate the handle inside the iterator: cancellation before the first
    // pull must not rely on a never-started generator's finally block.
    async function* chunks() {
      let handle
      const verify = async () => {
        if (stamp(await handle.stat({ bigint: true })) !== version || (await check(file)).version !== version) reject('VERSION_CHANGED')
      }
      try {
        signal.throwIfAborted()
        handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        await verify()
        yield* handle.createReadStream({ signal, autoClose: false, highWaterMark: 512 * 1024 })
        await verify()
      } catch { signal.throwIfAborted(); reject('VERSION_CHANGED') }
      finally { await handle?.close() }
    }
    return response(Readable.from(chunks(), { objectMode: false, signal }), bytes)
  } }
}

export async function planSaved(job, manifest, signal) {
  if (!sealed(job)) reject('NOT_FOUND')
  const list = receipts.get(job), items = [], missing = ['quality:saved-selection'], covers = []
  for (const f of list) {
    signal.throwIfAborted()
    try { if ((await check(f.file)).version !== f.version) reject('VERSION_CHANGED') } catch { reject('VERSION_CHANGED') }
    if (f.kind === 'cover') covers.push(pinned(f))
    else items.push({ kind: f.kind, quality: '已保存成品（不代表平台最高档）', object: pinned(f) })
  }
  if (covers.length > 1) missing.push('cover:multiple')
  return { platform: 'download', sourceId: job.id, version: digest([manifest?.version, list.map(f => f.version)]),
    origin: manifest?.platform, originLocator: manifest?.locator, title: job.title, items, missing,
    cover: covers.length === 1 ? covers[0] : undefined }
}

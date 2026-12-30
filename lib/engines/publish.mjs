import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join, parse, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Keep the work/part id and quality tags verbatim. Never add a bracketed
// token which could be mistaken for a source id when reading older downloads.
function alternative(file, attempt) {
  const { dir, name, ext } = parse(file)
  const suffix = attempt <= 8 ? attempt : randomUUID().slice(0, 8)
  const track = /\.(?:audio|video)$/i.exec(name)?.[0] || ''
  return join(dir, `${name.slice(0, name.length - track.length)} (${suffix})${track}${ext}`)
}

// Windows can briefly lock a file after close. Recheck ownership on each
// attempt when removing a reservation in the public download directory.
async function retire(path, owned) {
  for (let i = 0; i < 4; i++) {
    try {
      if (owned && !await owned()) return
      await fs.unlink(path)
      return
    } catch (err) {
      if (err.code === 'ENOENT' || i === 3) return
      await delay(25 * (i + 1))
    }
  }
}

// Volumes without hard links: reserve with O_EXCL, never with an existence
// check. Verify the empty reservation again after closing it (Windows) and
// before replacing or cleaning it. The media stays on the same volume.
async function reservedMove(temp, target, signal) {
  let handle, owner
  try { handle = await fs.open(target, 'wx', 0o600) } catch (err) {
    if (err.code === 'EEXIST') return false
    throw err
  }
  async function owned() {
    const st = await fs.lstat(target, { bigint: true })
    return owner && st.isFile() && st.size === 0n && st.nlink === 1n &&
      st.dev === owner.dev && st.ino === owner.ino && st.birthtimeNs === owner.birthtimeNs && st.mtimeNs === owner.mtimeNs
  }
  try {
    try { owner = await handle.stat({ bigint: true }) } finally { await handle.close() }
    // Concurrent exclusive opens and file scanners can briefly prevent a
    // Windows rename. Recheck both the reservation and cancellation on retry.
    for (let i = 0; ; i++) {
      if (!await owned()) throw new Error('目标位置已变化，未保存')
      signal?.throwIfAborted()
      try { await fs.rename(temp, target); return true } catch (err) {
        if (!['EPERM','EACCES','EBUSY'].includes(err.code) || i === 3) throw err
        await delay(25 * (i + 1))
      }
    }
  } catch (err) {
    await retire(target, owned)
    throw err
  }
}

const unsupported = new Set(['ENOTSUP','EOPNOTSUPP','ENOSYS','EPERM','EACCES','EXDEV','EMLINK','EINVAL','UNKNOWN'])

/** Publish one completed staging file and return the path actually committed. */
export async function publishFile(temp, file, signal) {
  const original = resolve(file)
  if (!relative(temp, original)) throw new Error('暂存路径不能与成品相同')
  let reserve = false
  for (let i = 0; i < 32; i++) {
    const target = i ? alternative(original, i) : original
    signal?.throwIfAborted()
    if (!reserve) {
      try { await fs.link(temp, target) } catch (err) {
        if (err.code === 'EEXIST') continue
        if (!unsupported.has(err.code)) throw err
        reserve = true
      }
      // Link is the commit point. Cancellation or a staging cleanup error
      // afterwards must not roll back this save or submit it under a new name.
      if (!reserve) { await retire(temp); return target }
    }
    signal?.throwIfAborted()
    if (await reservedMove(temp, target, signal)) return target
  }
  throw new Error('同名文件过多，未覆盖已有文件')
}

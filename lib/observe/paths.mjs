import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { DSH_HOME } from '../engines/paths.mjs'
import { isWithin } from '../storage.mjs'

export const observeRoot = resolve(DSH_HOME, 'video-lens-observe-v1')
const fold = path => process.platform === 'win32' ? path.toLowerCase() : path

// Resolve existing parents even before a destination exists. A later panel
// setting or an alias of a private directory must not turn it into a gallery.
async function physical(path) {
  if (!isAbsolute(path)) throw new Error('absolute path required')
  let dir = resolve(path)
  const tail = []
  for (;;) {
    try { return fold(join(await realpath(dir), ...tail)) } catch (error) {
      if (error.code !== 'ENOENT' || dirname(dir) === dir) throw error
      tail.unshift(basename(dir))
      dir = dirname(dir)
    }
  }
}

export async function overlapsPrivate(paths, includeParents = false, workRoot) {
  try {
    // Download history also excludes aliases of the legacy work directory.
    // Its own authenticated preview route still needs to read that directory.
    const privateDirs = [observeRoot, process.env.VLENS_OBSERVE_INBOX, workRoot].filter(Boolean)
    const roots = await Promise.all(privateDirs.map(physical))
    const others = await Promise.all(paths.filter(Boolean).map(physical))
    if (includeParents && roots.length > 1 && (isWithin(roots[0], roots[1]) || isWithin(roots[1], roots[0]))) return true
    return others.some(dir => roots.some(root => isWithin(root, dir) || includeParents && isWithin(dir, root)))
  } catch { return true }
}

import { AsyncLocalStorage } from 'node:async_hooks'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { fail } from './clock.mjs'

const active = new AsyncLocalStorage()
const compress = promisify(zlib.deflate), expand = promisify(zlib.inflate)
const maxEntry = 8 << 20, maxRetained = 24 << 20, maxCount = 48
const maxRegionsPerItem = 8 // included in the shared entry and byte limits
const maxScan = 12 << 20 // one 1080p RGBA picture with its strip, sequential only

// Don't inherit the current reader's async context or root an abandoned store.
const schedule = AsyncLocalStorage.bind((target, delay) => {
  const timer = setTimeout(wake, delay, target)
  timer.unref?.()
  return timer
})
function wake(target) { target.deref()?.() }

// A retained read/finish handle (or async descendant) keeps only an empty cell
// after delivery, not a lease, snapshot or the store's closures.
function handle(cell) {
  return {
    read: callback => active.run(cell, callback, cell.page?.lease),
    finish: commit => cell.page?.finish(commit),
  }
}

// One LRU per private store, including provisional entries. A lease only
// publishes after read, delivery and the last liveness check all succeed.
// Neither an extended async descendant nor a direct reader has a replay scope.
export function createReplay(room, { idleMs = 300_000, now = () => performance.now() } = {}) {
  const entries = new Map()
  let bytes = 0, timer
  function drop(key) {
    bytes -= entries.get(key).size
    entries.delete(key)
    if (!entries.size && timer != null) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  function clear(id) {
    for (const [key, entry] of entries) if (!id || entry.id === id) drop(key)
  }
  function trim(time) {
    // room() is *additional* headroom after store debits. Use it as a
    // conservative ceiling too, never crediting unevacuated buffers as free.
    let limit = 0
    try {
      const free = room()
      if (free > 0) limit = Math.min(maxRetained, free)
    } catch {} // Optional reuse must not make a read fail.
    for (const [key, entry] of entries) {
      if (bytes <= limit && entry.until > time) break
      drop(key)
    }
    return limit
  }
  function arm() {
    if (!entries.size || timer != null) return
    const delay = Math.min(30_000, entries.values().next().value.until - now())
    timer = schedule(new WeakRef(sweep), Math.max(1, Math.ceil(delay)))
  }
  function sweep() {
    timer = undefined
    trim(now())
    arm()
  }
  function get(keys) {
    const time = now()
    if (entries.size) trim(time)
    return keys.map(key => {
      const entry = entries.get(key)
      if (!entry || entry.pending) return
      entry.until = time + idleMs
      entries.delete(key)
      entries.set(key, entry)
      return entry.data
    })
  }
  function scope(lease, allowance) {
    const id = lease.mediaId, cell = {}, token = Symbol()
    function keep(key, data, regionItem) {
      if (!cell.page || lease.signal.aborted || !(idleMs > 0)) return
      const time = now(), limit = trim(time)
      const size = data.bits ? data.bits.byteLength + data.topSix.byteLength : data.byteLength
      if (entries.has(key) || !size || size > Math.min(maxEntry, limit, allowance)) return
      let used = 0, regions = 0, oldest
      for (const [old, entry] of entries) if (entry.id === id) {
        used += entry.size
        if (regionItem && entry.regionItem === regionItem) {
          oldest ??= old
          regions++
        }
      }
      if (regions >= maxRegionsPerItem) {
        used -= entries.get(oldest).size
        drop(oldest)
      }
      for (const [old, entry] of entries) {
        if (used + size <= allowance) break
        if (entry.id === id) {
          used -= entry.size
          drop(old)
        }
      }
      while (entries.size >= maxCount || bytes + size > limit) drop(entries.keys().next().value)
      // Never pin a whole pipe via a subarray or share a buffer with a receiver.
      const copy = regionItem ? copyRegion(data) : Buffer.alloc(size)
      if (!regionItem) data.copy(copy)
      entries.set(key, { id, pending: token, data: copy, size, regionItem, until: time + idleMs })
      bytes += size
      arm()
    }
    function finish(commit) {
      cell.page = undefined
      for (const [key, entry] of entries) if (entry.pending === token) {
        if (commit) entry.pending = undefined
        else drop(key)
      }
    }
    cell.page = { lease, get, keep, finish }
    return handle(cell)
  }
  return { scope, clear, get bytes() { return bytes } }
}

function copyRegion(data) {
  return data.bits ? { bits: data.bits.slice(), topSix: data.topSix.slice() } : data.slice()
}

// Only the verified worker's typed arrays are reusable. Rebuild entries, refs,
// crops and cursors for the current page; never retain the restored snapshot.
export async function replayRegion(item, { sourceBox, from, to, peaks }, ff, scan) {
  const page = active.getStore()?.page
  if (!page || page.lease.snapshot.items[item.item - 1] !== item) return scan()
  const key = JSON.stringify([page.lease.mediaId, item.item, 'region', ff, sourceBox, from, to, peaks])
  const [hit] = page.get([key])
  if (hit) return copyRegion(hit)
  const result = await scan()
  page.keep(key, result, item.item)
  return result
}

// Only our own non-interlaced, lossless RGBA output. Replace the complete
// out-of-band strip with None/Up rows. The final strip row is always the
// same opaque background, so even Paeth/Up on the first content row still
// sees exactly the same pixels. Preserve all body scanlines and color chunks.
async function relabel(data, { width, height, labelHeight }, strip, signal) {
  if (data.readUInt32BE(16) !== width || data.readUInt32BE(20) !== height ||
    data.readUInt16BE(24) !== 0x0806 || data[28] !== 0) return
  const chunks = []
  let first, pos = 8
  while (pos + 12 <= data.length) {
    const end = pos + 12 + data.readUInt32BE(pos)
    if (end > data.length) return
    if (data.toString('latin1', pos + 4, pos + 8) === 'IDAT') {
      first ??= pos
      chunks.push(data.subarray(pos + 8, end - 4))
    } else if (first != null) break
    pos = end
  }
  if (!chunks.length || pos + 12 !== data.length || data.toString('latin1', pos + 4, pos + 8) !== 'IEND') return
  const stride = width * 4 + 1, size = stride * height
  const pixels = await expand(Buffer.concat(chunks), { maxOutputLength: size })
  if (pixels.length !== size || signal?.aborted) return
  for (let y = 0; y < labelHeight; y++) {
    const p = y * stride, start = y * width * 4
    if (y && !strip.compare(strip, start - width * 4, start, start, start + width * 4)) {
      pixels[p] = 2
      pixels.fill(0, p + 1, p + stride)
    } else {
      pixels[p] = 0
      strip.copy(pixels, p + 1, start, start + width * 4)
    }
  }
  const encoded = await compress(pixels, { level: 4, maxOutputLength: maxEntry })
  const result = Buffer.alloc(first + 12 + encoded.length + 12)
  data.copy(result, 0, 0, first)
  result.writeUInt32BE(encoded.length, first)
  result.write('IDAT', first + 4)
  encoded.copy(result, first + 8)
  result.writeUInt32BE(zlib.crc32(result.subarray(first + 4, -16)), result.length - 16)
  data.copy(result, result.length - 12, pos)
  return result
}

// Called only *after* the regular page, full object hash and local file checks.
// A cache miss keeps the existing decoder group intact, including pipe limits.
export async function replayBatch(file, meta, opts, frames, budget, strip, decode) {
  const page = active.getStore()?.page, first = frames[0]
  // Adjacent-frame proofs require the decoder. Never re-encode a lossy preview.
  if (!page || opts.all || !['image/png', 'raw/rgba'].includes(first.mediaType) ||
    first.labelHeight && (!zlib.crc32 || (first.width * 4 + 1) * first.height > maxScan)) return decode()
  const { mediaId, snapshot } = page.lease
  const matches = object => object?.meta === meta && object.file === file
  const item = matches(snapshot.cover) ? 0 : snapshot.items.find(p => matches(p.main))?.item
  if (item == null) return decode()
  const keys = frames.map(f => JSON.stringify([mediaId, item, f.pts, opts.crop, opts.preview === true,
    f.mediaType, f.width, f.height, f.labelHeight, opts.ff]))
  const hits = page.get(keys)
  if (hits.every(Boolean)) {
    const output = []
    let total = 0
    for (const [i, frame] of frames.entries()) {
      if (opts.signal?.aborted) fail('CANCELED')
      if (!frame.labelHeight && hits[i].length > budget - total) break
      const data = frame.labelHeight ? await relabel(hits[i], frame, strip(frame), opts.signal).catch(() => null)
        : Buffer.from(hits[i])
      if (!data || (total += data.length) > budget) break
      output.push(data)
    }
    if (opts.signal?.aborted) fail('CANCELED')
    if (output.length === frames.length) {
      for (const [i, frame] of frames.entries()) frame.data = output[i]
      return total
    }
  }
  hits.length = 0 // don't pin evicted entries throughout a cold decode
  const size = await decode()
  if (!opts.signal?.aborted) for (const [i, frame] of frames.entries()) page.keep(keys[i], frame.data)
  return size
}

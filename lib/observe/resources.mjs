// Local admission policy. File sizes come from the pinned source, never from
// a model-supplied quota. statfs.bavail is the caller's usable space, not bfree.
import { statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import { freemem, totalmem } from 'node:os'

const MiB = 1024 ** 2
export const scratch = 64 * MiB
export const openCeiling = 6 * 3600_000
const fail = code => { throw Object.assign(new Error('Resource unavailable'), { code }) }

export async function volume(path, preview) {
  // The first approval does not create a private directory. Estimate on the
  // closest existing ancestor; the real task must check its exact directory.
  for (;;) {
    try { return await statfs(path, { bigint: true }) } catch (error) {
      if (!preview || error.code !== 'ENOENT' || dirname(path) === path) throw error
      path = dirname(path)
    }
  }
}

export function diskRoom({ bavail, blocks, bsize }) {
  if (![bavail, blocks, bsize].every(v => typeof v === 'bigint') || bavail < 0n || blocks <= 0n || bsize <= 0n) fail('STORAGE_UNAVAILABLE')
  const unit = BigInt(MiB)
  const reserve = Number((blocks * bsize + 100n * unit - 1n) / (100n * unit))
  const margin = Math.min(8192, Math.max(512, reserve)) * MiB
  const room = (bavail > blocks ? blocks : bavail) * bsize - BigInt(margin)
  return { margin, room }
}

export function systemMemory() {
  const limit = process.constrainedMemory?.()
  const total = Math.min(totalmem(), limit > 0 ? limit : Infinity)
  return { total, available: Math.min(total, freemem(), process.availableMemory?.() ?? Infinity) }
}

// Retained indexes count against a fraction of installed/allowed RAM. The
// second test protects the live machine, including not-yet-allocated workers.
// Do not debit retained arrays twice: they already reduce available memory.
export function memoryRoom({ total, available }, retained, inflight) {
  if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(available) || available < 0) fail('INDEX_LIMIT')
  const guard = Math.min(1024 * MiB, Math.max(128 * MiB, Math.ceil(total / 16)))
  const peak = Math.max(0, Math.floor((Math.min(total, available) - guard) / 2) - inflight)
  return { peak, index: Math.max(0, Math.min(peak, Math.floor(total / 8) - retained)) }
}

// Time budgets are watchdogs, not throughput promises. Scale the file passes
// separately from the native pixel pass: compression ratio is not duration.
export const ioTime = (bytes, base = 30_000) => Math.min(openCeiling, base + Math.ceil(bytes * 1000 / (32 * MiB)))
export const stagingTime = (bytes, remote) => Math.min(openCeiling, 30 * 60_000 + Math.ceil(bytes * 1000 / ((remote ? 1 : 8) * MiB)))
export const rasterTime = (frames, frameBytes) => Math.min(openCeiling, 90_000 + frames * 2 + Math.ceil(frames * frameBytes / 65536))

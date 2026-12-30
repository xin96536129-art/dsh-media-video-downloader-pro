// Process-private sidecar. The store owns the directory, receipt and cleanup
// (including partial writes). Never discover receipts by scanning the disk.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { Deserializer, Serializer } from 'node:v8'

const name = '.vlens-index'
const chunk = 1024 ** 2
const sha = () => createHash('sha256')
function check(ok, code = 'INTEGRITY_FAILED') {
  if (!ok) throw Object.assign(new Error('Index unavailable'), { code })
}

// ingest freezes plain records and arrays. The clock, cue and worker indexes
// contain owned typed arrays, not the builders or their methods. Transfer each
// backing store once, preserving offsets, shared views and floating-point bits.
function encode(snapshot) {
  const writer = new Serializer(), buffers = new Set(), seen = new WeakSet()
  let memory = 65536
  function visit(value) {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    memory += 256
    if (ArrayBuffer.isView(value)) {
      const { buffer } = value
      // A Node Buffer may expose unrelated pool bytes outside its view.
      check(!Buffer.isBuffer(value) && buffer instanceof ArrayBuffer && !buffer.resizable)
      if (!buffers.has(buffer)) {
        writer.transferArrayBuffer(buffers.size, buffer)
        buffers.add(buffer)
        memory += buffer.byteLength + 128
      }
      return
    }
    const array = Array.isArray(value)
    check(Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype))
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === 'length') continue
      const prop = Object.getOwnPropertyDescriptor(value, key)
      check(typeof key === 'string' && prop.enumerable && Object.hasOwn(prop, 'value'))
      memory += 64
      visit(prop.value)
    }
  }
  visit(snapshot)
  writer.writeHeader()
  writer.writeValue(snapshot)
  const meta = writer.releaseBuffer()
  check(meta.length <= 32 * chunk && buffers.size <= 65536, 'INDEX_LIMIT')
  const lengths = Buffer.alloc(8 * buffers.size)
  let bytes = lengths.length + meta.length, offset = 0
  for (const buffer of buffers) {
    lengths.writeDoubleLE(buffer.byteLength, offset)
    offset += 8
    bytes += buffer.byteLength
  }
  // Include the encoded header during reload, decoded strings and table.
  return { lengths, meta, buffers, bytes, memory: memory + meta.length * 3 + lengths.length }
}

async function transfer(file, data, hash, signal, writing) {
  for (let pos = 0; pos < data.length;) {
    signal.throwIfAborted()
    const part = data.subarray(pos, pos + chunk)
    const n = writing ? (await file.write(part)).bytesWritten : (await file.read(part)).bytesRead
    check(n > 0)
    hash.update(part.subarray(0, n))
    pos += n
  }
}

function regular(stat, bytes) {
  check(stat.isFile() && stat.nlink === 1n && stat.size === BigInt(bytes))
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':')
}

export async function writeIndex(dir, snapshot, signal, reserve) {
  signal.throwIfAborted()
  const { lengths, meta, buffers, bytes, memory } = encode(snapshot)
  await reserve(bytes)
  signal.throwIfAborted()
  const path = join(dir, name), head = sha(), body = sha()
  const file = await open(path, 'wx', 0o600)
  try {
    await transfer(file, lengths, head, signal, true)
    await transfer(file, meta, head, signal, true)
    for (const buffer of buffers) await transfer(file, Buffer.from(buffer), body, signal, true)
  } finally { await file.close() }
  // Windows may finalize timestamps only on close.
  const stamp = regular(await lstat(path, { bigint: true }), bytes)
  signal.throwIfAborted()
  return Object.freeze({ bytes, memory, stamp, table: lengths.length, meta: meta.length,
    headerHash: head.digest('hex'), dataHash: body.digest('hex') })
}

function freeze(value) {
  if (value && typeof value === 'object' && !ArrayBuffer.isView(value) && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Array.isArray(value) ? value : Object.values(value)) freeze(child)
  }
  return value
}

export async function readIndex(dir, receipt, signal) {
  signal.throwIfAborted()
  try {
    const { bytes, stamp, table, meta, headerHash, dataHash } = receipt
    const path = join(dir, name), head = sha(), body = sha()
    const verify = stat => check(regular(stat, bytes) === stamp)
    verify(await lstat(path, { bigint: true }))
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      verify(await file.stat({ bigint: true }))
      const lengths = Buffer.allocUnsafe(table), metadata = Buffer.allocUnsafe(meta)
      await transfer(file, lengths, head, signal, false)
      await transfer(file, metadata, head, signal, false)
      // No disk-controlled allocations before authenticating the size table.
      check(head.digest('hex') === headerHash)
      const buffers = []
      let left = bytes - table - meta
      for (let i = 0; i < table; i += 8) {
        signal.throwIfAborted()
        const size = lengths.readDoubleLE(i)
        check(Number.isSafeInteger(size) && size >= 0 && size <= left)
        left -= size
        const buffer = new ArrayBuffer(size)
        await transfer(file, Buffer.from(buffer), body, signal, false)
        buffers.push(buffer)
      }
      check(left === 0 && body.digest('hex') === dataHash)
      verify(await file.stat({ bigint: true }))
      verify(await lstat(path, { bigint: true }))
      signal.throwIfAborted()
      const reader = new Deserializer(metadata)
      buffers.forEach((buffer, id) => reader.transferArrayBuffer(id, buffer))
      check(reader.readHeader())
      return freeze(reader.readValue())
    } finally { await file.close() }
  } catch {
    signal.throwIfAborted()
    check(false)
  }
}

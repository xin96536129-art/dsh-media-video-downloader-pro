import { createWriteStream } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { sourceBody } from '../sources/request.mjs'

// No stitching: a single range must cover byte zero through the last byte.
// Callers separately check identity encoding and the actual streamed count.
export function completeRangeBytes(range, length) {
  const match = /^bytes 0-(\d+)\/(\d+)$/i.exec(range || '')
  const size = Number(match?.[2])
  if (!Number.isSafeInteger(size) || size <= 0 || Number(match[1]) !== size - 1 ||
      (length !== null && Number(length) !== size)) return 0
  return size
}

// Ordinary transfers are whole objects. A 206 is acceptable only if the
// declared range covers the whole entity; decoded content may have no length.
export function wholeBytes(res) {
  const length = res.headers.get('content-length'), range = res.headers.get('content-range')
  const encoded = !/^identity$/i.test(res.headers.get('content-encoding') || 'identity')
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(+length) || !+length)) return null
  if (res.status === 206 && !encoded) return completeRangeBytes(range, length) || null
  if (res.status !== 200 || range !== null) return null
  return encoded ? 0 : Number(length)
}

/**
 * 把 fetch 的响应体流式写入文件。
 * - 边下边写，不把整段视频放进内存；
 * - 先写到同目录的 `.part` 临时文件，完整成功后才发布；缺省用 rename 提交私有中间文件；
 *   失败/取消只清理本次临时文件，绝不删除目标位置已有的旧成品；
 * - 支持 onProgress(received, total) 与 AbortSignal；
 * - 写流 error 交给 pipeline 处理，不会因未监听 error 带崩宿主。
 */
export async function streamResponseToFile(res, file, { onProgress, signal, verify, stage, expectedBytes, progressStep = 262144, publish } = {}) {
  if (!res.ok || /^(?:text\/html|application\/json|application\/dash\+xml|(?:audio|application)\/(?:vnd\.apple\.|x-)?mpegurl)/i.test(res.headers.get('content-type') || '')) {
    await res.body?.cancel().catch(() => {})
    throw new Error(res.ok ? '收到网页或错误提示而非视频/音频' : `HTTP ${res.status}`)
  }
  if (!res.body) throw new Error('响应没有 body')
  const declared = wholeBytes(res)
  if (declared === null) {
    await res.body.cancel().catch(() => {})
    throw new Error('下载不完整：响应未提供可核对的完整字节范围')
  }
  // A complete-looking response may still be a different-sized object. Check
  // the frozen source byte count independently, even on an unframed 200.
  const mismatch = detail => Object.assign(new Error(`${stage === 'audio' ? '音轨' : '原件'}传输：字节数不符，预期 ${expectedBytes} 字节，${detail} 字节，未保存。请重新解析后重试。`),
    { code:'SOURCE_MISMATCH' })
  if (expectedBytes && declared && declared !== expectedBytes) {
    await res.body.cancel().catch(() => {})
    throw mismatch(`响应声明 ${declared}`)
  }
  const total = expectedBytes || declared
  let received = 0
  let lastReport = 0
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length
      if (expectedBytes && received > expectedBytes) return callback(mismatch(`已收到至少 ${received}`))
      if (received - lastReport >= progressStep) {
        lastReport = received
        onProgress?.(received, total)
      }
      callback(null, chunk)
    },
  })
  const tmp = `${file}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.part`
  let owned = false
  try {
    // Let fs batch adjacent network chunks with writev, without caching an entire response.
    const input = Readable.fromWeb(sourceBody(res))
    const output = createWriteStream(tmp, { flags: 'wx', highWaterMark: 512 * 1024 })
    output.once('open', () => { owned = true })
    const stages = [input, meter, output]
    await (signal ? pipeline(...stages, { signal }) : pipeline(...stages))
    signal?.throwIfAborted()
    if (expectedBytes && received !== expectedBytes) throw mismatch(`实际收到 ${received}`)
    if (!received) throw new Error('下载内容为空')
    if (total && received !== total) throw new Error(`下载不完整 ${received}/${total}`)
    if (verify) await verify(tmp)
    signal?.throwIfAborted()
    if (publish) await publish(tmp, file, signal)
    else await rename(tmp, file)
  } catch (err) {
    if (owned) await rm(tmp, { force: true, maxRetries: 3 }).catch(() => {})
    throw err
  }
  onProgress?.(received, total || received)
  return received
}

import { createWriteStream } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/**
 * 把 fetch 的响应体流式写入文件。
 * - 边下边写，不把整段视频放进内存；
 * - 先写到同目录的 `.part` 临时文件，**完整成功后才 rename 到目标**；
 *   失败/取消只清理本次临时文件，绝不删除目标位置已有的旧成品；
 * - 支持 onProgress(received, total) 与 AbortSignal；
 * - 写流 error 交给 pipeline 处理，不会因未监听 error 带崩宿主。
 */
export async function streamResponseToFile(res, file, { onProgress, signal, progressStep = 262144 } = {}) {
  if (!res.ok || /^(?:text\/html|application\/json|application\/dash\+xml|(?:audio|application)\/(?:vnd\.apple\.|x-)?mpegurl)/i.test(res.headers.get('content-type') || '')) {
    await res.body?.cancel().catch(() => {})
    throw new Error(res.ok ? '收到网页或错误提示而非视频/音频' : `HTTP ${res.status}`)
  }
  if (!res.body) throw new Error('响应没有 body')
  const length = res.headers.get('content-length')
  const range = res.headers.get('content-range')
  const encoded = !/^identity$/i.test(res.headers.get('content-encoding') || 'identity')
  let total = Number(length) || 0
  // 此处没有分片拼接。206 的 Content-Length 只是片段长度，必须能核对整个资源与实收字节。
  if (res.status === 206 || range !== null) {
    const match = /^bytes 0-(\d+)\/(\d+)$/i.exec(range || '')
    const size = Number(match?.[2])
    if (!match || !Number.isSafeInteger(size) || Number(match[1]) !== size - 1 || encoded || (length !== null && total !== size)) {
      await res.body.cancel().catch(() => {})
      throw new Error('下载不完整：响应未提供可核对的完整字节范围')
    }
    total = size
  }
  let received = 0
  let lastReport = 0
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length
      if (received - lastReport >= progressStep) {
        lastReport = received
        onProgress?.(received, total)
      }
      callback(null, chunk)
    },
  })
  const tmp = `${file}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.part`
  try {
    const stages = [Readable.fromWeb(res.body), meter, createWriteStream(tmp)]
    await (signal ? pipeline(...stages, { signal }) : pipeline(...stages))
    signal?.throwIfAborted()
    if (!received) throw new Error('下载内容为空')
    if (total && received !== total && !encoded) throw new Error(`下载不完整 ${received}/${total}`)
    await rename(tmp, file)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
  onProgress?.(received, total || received)
  return received
}

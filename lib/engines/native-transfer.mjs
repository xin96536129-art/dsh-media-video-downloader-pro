import { randomUUID } from 'node:crypto'
import { mkdir, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { streamResponseToFile, wholeBytes } from './stream.mjs'
import { publishFile } from './publish.mjs'
import { requestDetail, sourceBody, sourceRequest } from '../sources/request.mjs'
import { savedDouyinOriginal } from '../sources/douyin-pin.mjs'
import { checkMeasurement } from './media-meta.mjs'
import { startJob } from '../jobs.mjs'
import { bindFfmpeg, createDownloadPlan } from '../download-plan.mjs'

// Shared native transfers. The platform supplies vetted selections and request headers.
export function safeName(value, max = 90) {
  const clean = String(value || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, max)
  return clean.replace(/[. ]+$/, '') || 'media'
}

export function imageExtFrom(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg'
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp'
  if (buf.toString('hex', 0, 8) === '89504e470d0a1a0a') return '.png'
  if (/^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return '.gif'
  if (/^ftypavi[fs]$/.test(buf.toString('latin1', 4, 12))) return '.avif'
  throw new Error('返回内容不是支持的图片')
}

async function openArtwork(url, headers, signal) {
  if (!/^https?:\/\//i.test(url)) throw new Error('图片地址无效')
  // Budget 30 seconds per image for headers + body. A slow predecessor in
  // the ordered queue must not consume the next image's read timeout.
  const controller = new AbortController()
  const expire = () => controller.abort(new DOMException('Timeout', 'TimeoutError'))
  const start = performance.now(), timer = setTimeout(expire, 30000).unref()
  let res
  try {
    res = await sourceRequest('image', url, { headers,
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal })
  } finally { clearTimeout(timer) }
  const type = res.headers.get('content-type') || 'application/octet-stream'
  if (!res.ok || !res.body || /^text\/html|^application\/json/i.test(type)) {
    await res.body?.cancel().catch(() => {})
    throw new Error('未返回图片')
  }
  const total = wholeBytes(res)
  if (total === null || total > 32 * 1024 * 1024) {
    await res.body.cancel().catch(() => {})
    throw new Error(total === null ? '图片传输：返回的字节范围不完整' : '图片超过 32 MiB')
  }
  return { res, total, expire, remaining: Math.max(1, 30000 - (performance.now() - start)) }
}

async function readArtwork({ res, total, expire, remaining }, signal) {
  if (signal?.aborted) {
    await res.body.cancel().catch(() => {})
    signal.throwIfAborted()
  }
  // Assemble ordinary, length-delimited images directly. Never reserve a large
  // buffer from a remote header or expose an unfilled tail after a short read.
  const chunks = []
  let size = 0, target
  const timer = setTimeout(expire, remaining).unref()
  try {
    for await (const chunk of sourceBody(res)) {
      signal?.throwIfAborted()
      size += chunk.length
      if (size > 32 * 1024 * 1024) throw new Error('图片超过 32 MiB')
      if (total && size > total) throw new Error('图片传输：收到的图片不完整')
      if (total && total <= 4 * 1024 * 1024) {
        target ??= Buffer.alloc(total)
        target.set(chunk, size - chunk.length)
      } else chunks.push(chunk)
    }
  } finally { clearTimeout(timer) }
  if (!size || total && size !== total) throw new Error('图片传输：收到的图片不完整')
  const body = target || Buffer.concat(chunks, size)
  return { type: 'image/' + imageExtFrom(body).slice(1).replace('jpg', 'jpeg'), body }
}

export async function fetchArtwork(url, headers, signal) {
  return readArtwork(await openArtwork(url, headers, signal), signal)
}

// A preview signature alone isn't enough to commit a file. Reject obvious
// truncation even for chunked responses; observation still decodes the image.
function savedImageExt(body) {
  const ext = imageExtFrom(body)
  if (ext === '.png' && (body.length < 45 || body.subarray(-12).toString('hex') !== '0000000049454e44ae426082') ||
      ext === '.jpg' && (body.indexOf(Buffer.from([0xff, 0xda])) < 2 ||
        body.lastIndexOf(Buffer.from([0xff, 0xd9])) <= body.indexOf(Buffer.from([0xff, 0xda]))) ||
      ext === '.webp' && (body.length < 20 || body.readUInt32LE(4) + 8 !== body.length) ||
      ext === '.gif' && (body.length < 14 || body.at(-1) !== 0x3b) ||
      ext === '.avif' && (body.length < 24 || body.readUInt32BE(0) >= body.length)) {
    throw new Error('图片传输：文件结构不完整，未保存')
  }
  return ext
}

export async function saveArtwork(context, { images, covers, avatar, author }, base, fetchBytes, openImage) {
  const { job, signal, addItem, track, notify } = context
  // Native albums: overlap only the request latency. Pull one body at a time
  // in selection order, not three 32 MiB images plus their assembly buffers.
  const pending = []
  let next = 0, window = 3
  async function nextImage() {
    while (pending.length < window && next < images.length && !signal.aborted) {
      const url = images[next++].url
      pending.push(openImage(url, signal).catch(error => {
        window = 1 // no retries or continued speculation after a refusal
        return { error }
      }))
    }
    signal.throwIfAborted()
    const response = await pending.shift()
    if (response.error) throw response.error
    return readArtwork(response, signal)
  }
  async function save(kind, label, url, stem) {
    const item = addItem(kind, label)
    const progress = track(item, 'image')
    const temp = join(job.dir, `.image-${randomUUID()}.part`)
    let owned = false
    try {
      const { body } = kind === 'image' && openImage ? await nextImage() : await fetchBytes(url, signal)
      signal.throwIfAborted()
      progress(body.length, body.length)
      const file = join(job.dir, stem + savedImageExt(body))
      signal.throwIfAborted()
      const handle = await open(temp, 'wx')
      owned = true
      try { await handle.writeFile(body, { signal }) } finally { await handle.close() }
      signal.throwIfAborted()
      item.file = await publishFile(temp, file, signal)
      item.status = 'done'
    } catch (error) {
      if (owned) await rm(temp, { force: true }).catch(() => {})
      signal.throwIfAborted()
      item.status = 'error'
      item.error = error.message
    }
    notify()
  }
  try {
    for (const image of images) {
      await save('image', image.label, image.url, `${base}_${safeName(image.label, 16)}`)
    }
  } finally {
    // A late response must not outlive cancellation or leave its body leased.
    await Promise.all(pending.map(async p => (await p).res?.body?.cancel().catch(() => {})))
  }
  for (const cover of covers) {
    const label = cover.label && cover.label !== '封面' ? cover.label : ''
    await save('cover', label ? `封面 · ${label}` : '封面', cover.url,
      `${base}_封面${label ? '_' + safeName(label, 12) : ''}`)
  }
  if (avatar) {
    await save('avatar', `作者头像 · ${author}`, avatar, `${safeName(author, 40)}_头像`)
  }
}

export async function downloadStream(urls, file, headers, onProgress, signal, redirect = 'follow', verify, stage = 'transfer', expectedBytes, publish) {
  let failure
  let committing = false
  const commit = publish && ((...args) => { committing = true; return publish(...args) })
  if (expectedBytes) headers = { ...headers, 'Accept-Encoding': 'identity' }
  for (const url of urls.filter(Boolean)) {
    signal.throwIfAborted()
    try {
      if (!/^https?:\/\//i.test(url)) throw new Error('媒体地址无效')
      const res = await sourceRequest(stage, url, { headers, signal, redirect })
      if (redirect === 'manual' && res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {})
        throw Object.assign(new Error(`原件传输：HTTP ${res.status}，媒体地址重定向，请重新解析。`), { code: 'SOURCE_MISMATCH' })
      }
      return await streamResponseToFile(res, file, { onProgress, signal, verify, stage, expectedBytes, publish: commit })
    } catch (err) {
      signal.throwIfAborted()
      if (committing) throw err // a local publication failure is not a reason to fetch another CDN
      if (['SOURCE_RESTRICTED','SOURCE_MISMATCH','VERSION_CHANGED'].includes(err.code)) throw err
      failure = err
    }
  }
  if (requestDetail(failure)) throw failure
  throw new Error(`所有 CDN 都失败了：${failure?.message || '没有有效的流地址'}`)
}

// Legacy direct engine calls return a job even on invalid picks. The host path always
// passes a completed plan and never hands an engine the candidate list or client input.
export function startPlannedJob(source, req, info, onUpdate, transfer, findFfmpeg) {
  return startJob(req.plan?.title || info?.title, req.outDir, onUpdate, async context => {
    if (req.plan) return transfer(context, req.plan)
    const selected = createDownloadPlan({ ...info, source }, { pick: req.pick || {} })
    const ffmpeg = selected.video?.merge || selected.audioFormat === 'mp3' ? await findFfmpeg?.(req.ffmpeg) : null
    context.signal.throwIfAborted()
    return transfer(context, bindFfmpeg(selected, ffmpeg))
  }, req.afterTransfer)
}

/** Single-track video or image collections. Bilibili DASH uses its own muxer. */
export function startMediaJob(source, req, info, onUpdate, headers) {
  return startPlannedJob(source, req, info, onUpdate, async (context, plan) => {
    const { id, title, video, quality, artwork } = plan
    const { signal, addItem, track, notify } = context
    await mkdir(req.outDir, { recursive: true })
    const base = `${safeName(title, 45)}[${safeName(id, 32)}]`
    if (video) {
      const label = `${video.groupLabel || video.label || ''}${video.fps ? ` ${video.fps}fps` : ''}${video.codec ? ` · ${video.codec}` : ''}`
      const item = addItem('video', `视频 ${label}`.trim())
      const suffix = quality ? ` [${safeName(quality, 36)}]` : ''
      const file = join(req.outDir, `${base}${suffix}.mp4`)
      try {
        const original = source === 'douyin' && savedDouyinOriginal(video)
        const onProgress = track(item, 'download'), verify = path => checkMeasurement(video,path,signal)
        const publish = async (temp, target, active) => { item.file = await publishFile(temp, target, active) }
        if (original) {
          const response = await original.open(signal)
          await streamResponseToFile(response, file, { onProgress, signal, verify, publish, stage:'transfer', expectedBytes:video.bytes })
        } else {
          await downloadStream([video.url, ...(video.backups || [])], file, headers, onProgress, signal, 'follow',
            verify, 'transfer', video.bytes, publish)
        }
        item.status = 'done'
      } catch (err) {
        signal.throwIfAborted()
        item.status = 'error'
        item.error = err.message
      }
      notify()
    }
    await saveArtwork(context, artwork, base, (url, sig) => fetchArtwork(url, headers, sig),
      (url, sig) => openArtwork(url, headers, sig))
  })
}

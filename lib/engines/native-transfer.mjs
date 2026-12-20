import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { streamResponseToFile } from './stream.mjs'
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

export async function fetchArtwork(url, headers, signal) {
  if (!/^https?:\/\//i.test(url)) throw new Error('图片地址无效')
  const timeout = AbortSignal.timeout(30000)
  const res = await fetch(url, { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const type = res.headers.get('content-type') || 'application/octet-stream'
  if (!res.body || /^text\/html|^application\/json/i.test(type)) throw new Error('未返回图片')
  const chunks = []
  let size = 0
  for await (const chunk of res.body) {
    signal?.throwIfAborted()
    size += chunk.length
    if (size > 32 * 1024 * 1024) throw new Error('图片超过 32 MiB')
    chunks.push(chunk)
  }
  if (!size) throw new Error('图片为空')
  const body = Buffer.concat(chunks, size)
  return { type: 'image/' + imageExtFrom(body).slice(1).replace('jpg', 'jpeg'), body }
}

export async function saveArtwork(context, { images, covers, avatar, author }, base, fetchBytes) {
  const { job, signal, addItem, track, notify } = context
  async function save(kind, label, url, stem) {
    const item = addItem(kind, label)
    const progress = track(item, 'image')
    const temp = join(job.dir, `.image-${randomUUID()}.part`)
    let owned = false
    try {
      const { body } = await fetchBytes(url, signal)
      signal.throwIfAborted()
      progress(body.length, body.length)
      const file = join(job.dir, stem + imageExtFrom(body))
      signal.throwIfAborted()
      const handle = await open(temp, 'wx')
      owned = true
      try { await handle.writeFile(body, { signal }) } finally { await handle.close() }
      signal.throwIfAborted()
      await rename(temp, file)
      item.file = file
      item.status = 'done'
    } catch (error) {
      if (owned) await rm(temp, { force: true }).catch(() => {})
      signal.throwIfAborted()
      item.status = 'error'
      item.error = error.message
    }
    notify()
  }
  for (const image of images) {
    await save('image', image.label, image.url, `${base}_${safeName(image.label, 16)}`)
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

export async function downloadStream(urls, file, headers, onProgress, signal) {
  let failure
  for (const url of urls.filter(Boolean)) {
    signal.throwIfAborted()
    try {
      if (!/^https?:\/\//i.test(url)) throw new Error('媒体地址无效')
      const res = await fetch(url, { headers, signal })
      return await streamResponseToFile(res, file, { onProgress, signal })
    } catch (err) {
      signal.throwIfAborted()
      failure = err
    }
  }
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
  })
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
        await downloadStream([video.url, ...(video.backups || [])], file, headers, track(item, 'download'), signal)
        item.file = file
        item.status = 'done'
      } catch (err) {
        signal.throwIfAborted()
        item.status = 'error'
        item.error = err.message
      }
      notify()
    }
    await saveArtwork(context, artwork, base, (url, sig) => fetchArtwork(url, headers, sig))
  })
}

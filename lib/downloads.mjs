import { mkdir, mkdtemp, rmdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { createDownloadPlan, bindFfmpeg } from './download-plan.mjs'
import { startNativeDownload } from './engines/acquire.mjs'
import { fetchArtwork, saveArtwork, safeName } from './engines/native-transfer.mjs'
import { streamResponseToFile } from './engines/stream.mjs'
import { sourceRequest } from './sources/request.mjs'
import { transferYtdlp } from './engines/ytdlp-transfer.mjs'
import { startJob } from './jobs.mjs'
import { startDirect, webUrl } from './media.mjs'
import { badRequest, safeText } from './protocol.mjs'
import { atomicWrite } from './storage.mjs'

function artwork(context, plan, name, headers) {
  return saveArtwork(context, plan.artwork, name, (src, signal) => fetchArtwork(src, headers, signal))
}

async function transferBrowser(context, plan, headers) {
  const { job, signal, addItem, track } = context
  const { video } = plan
  if (video) {
    const item = addItem('video', '视频')
    try {
      const src = webUrl(video.url)
      if (/\.(?:m3u8|mpd)$/i.test(src.pathname)) throw new Error('浏览器通道不支持 HLS/DASH 清单，请使用 yt-dlp 或直链')
      const ext = /\.(mp4|webm|mkv|mov|flv)$/i.exec(src.pathname)?.[1].toLowerCase() || 'mp4'
      const file = join(job.dir, 'video.' + ext)
      const res = await sourceRequest('transfer', src, { headers, signal })
      await streamResponseToFile(res, file, { onProgress: track(item, 'download'), signal })
      item.file = file; item.status = 'done'
    } catch (e) {
      signal.throwIfAborted()
      item.status = 'error'; item.error = e.message
    }
  }
  await artwork(context, plan, 'media', headers)
  const files = job.items.filter(item => item.file).map(item => relative(job.dir, item.file))
  signal.throwIfAborted()
  if (files.length) await atomicWrite(join(job.dir, 'meta.json'), JSON.stringify({
    title: safeText(plan.title), author: safeText(plan.artwork.author), source: 'browser', files,
  }))
}

async function transferUniversal(context, plan, url, headers, runtime) {
  const { signal, addItem, track, job } = context
  const { video, audioFormat, multiple, ffmpeg } = plan
  if (video || audioFormat) {
    const item = addItem(video ? 'video' : 'audio', video
      ? ['视频 ' + video.label, video.fps && `${video.fps}fps`, video.codec].filter(Boolean).join(' · ')
      : '音频 MP3')
    track(item, 'download')
    try {
      if (runtime.error) throw runtime.error
      if (runtime.resolved.kind === 'none') throw new Error('找不到 yt-dlp')
      await transferYtdlp({ ...runtime, url, video, audioOnly: !video, soundTrack: plan.soundTrack, multiple, dir: job.dir, signal, item, ffmpeg })
    } catch (e) {
      signal.throwIfAborted()
      item.status = 'error'; item.error = e.message
    }
  }
  await artwork(context, plan, safeName(plan.title), headers)
}

// Tool and HTTP calls share this one submission boundary. Only the *pending* submission
// follows the caller signal. Once accepted, the job has its own cancelable lifetime.
export function createDownloader({ loadConfig, findFfmpeg, defaultReferer, run, ytdlpRuntime, receipts }) {
  return async function download({ url, info, args, signal, config, selected, recovery }) {
    signal?.throwIfAborted()
    let selection
    try { selection = createDownloadPlan(info, args) } catch (e) { throw badRequest(e.message) }
    const cfg = config || await loadConfig()
    signal?.throwIfAborted()
    const native = ['bilibili', 'douyin', 'xhs'].includes(selection.source)
    // yt-dlp may also use a configured FFmpeg for single-format downloads (e.g.
    // fragmented media). Only a required mux or conversion must fail without it.
    const useBinary = selection.source === 'stream' || selection.video?.merge || selection.audioFormat === 'mp3'
      || (selection.source === 'ytdlp' && selection.video)
    const ffmpeg = useBinary ? await findFfmpeg() : ''
    signal?.throwIfAborted()
    let plan
    try { plan = bindFfmpeg(selection, ffmpeg) } catch (e) { throw badRequest(e.message) }
    selected?.(plan.manifest)
    const { source, video, audioFormat } = plan
    let runtime
    if (source === 'ytdlp' && (video || audioFormat)) {
      try { runtime = await ytdlpRuntime(cfg) } catch { runtime = { error: new Error('无法准备 yt-dlp，请检查配置和 Cookie 文件权限') } }
    }
    signal?.throwIfAborted()
    await mkdir(cfg.downloadDir, { recursive: true })
    signal?.throwIfAborted()
    const afterTransfer = receipts?.({ url, info, plan, root: cfg.downloadDir, recovery })
    if (native) return startNativeDownload(plan, cfg.downloadDir, afterTransfer)
    const referer = plan.referer || defaultReferer(url || video?.url)
    if (source === 'stream') return startDirect({ plan, run, cfg, referer, afterTransfer })
    const headers = { 'User-Agent': 'Mozilla/5.0', Referer: referer }
    if (source === 'browser') {
      const dir = await mkdtemp(join(cfg.downloadDir, 'browser-' + safeName(plan.id, 32) + '-'))
      const clean = () => rmdir(dir).catch(() => {}) // remove only empty folders
      if (signal?.aborted) { await clean(); signal.throwIfAborted() }
      return startJob(plan.title, dir, null, ctx => transferBrowser(ctx, plan, headers).finally(clean), afterTransfer)
    }
    headers.Referer ||= new URL(url).origin + '/'
    return startJob(plan.title, cfg.downloadDir, null, ctx => transferUniversal(ctx, plan, url, headers, runtime), afterTransfer)
  }
}

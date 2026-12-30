/** Shared source discovery for the panel and the tool. */
import { safeText } from './protocol.mjs'
import { requestDetail } from './sources/request.mjs'
import { bindDetails, details } from './sources/manifest.mjs'
import { mediaInput } from './media.mjs'
import { buildYtdlpVariants, extractedSidecars, requireResource, shortEdge, codecName, verifyTrack } from './engines/quality.mjs'
import { parseFrameRate, captureMeasurement, forwardMeasurement, streamEntries } from './engines/media-meta.mjs'
import { decorate, nativeProbe, browserProbe } from './engines/acquire.mjs'
import { loadConfig, run, cleanError, runYtdlp, ytdlpRuntime, findFfprobe } from './runtime.mjs'

async function probeByYtdlp(url, cfg, signal) {
  const runtime = await ytdlpRuntime(cfg)
  if (runtime.resolved.kind === 'none') {
    return {
      ok: false,
      message: '找不到可用的 yt-dlp：请确认插件 vendor 完整且系统有 Python 3.11+，或在配置里指定 ytdlpPath。',
    }
  }
  const r = await runYtdlp(runtime, url, ['--dump-single-json', '--no-playlist'], 120000, signal)
  if (r.code !== 0) {
    return { ok: false, message: `yt-dlp 解析失败：${cleanError(r.stderr) || '未知错误'}` }
  }
  let info
  try {
    info = JSON.parse(r.stdout.trim().split('\n').slice(-1)[0])
  } catch {
    return { ok: false, message: 'yt-dlp 返回的不是合法 JSON' }
  }
  verifyTrack(info)
  const denied = extractedSidecars(info)
  const qualities = buildYtdlpVariants(info)
  let ytdlpDuration = Number(info.duration) || 0
  let hasAudio = false
  /* 直链 / 某些 generic 页面：yt-dlp 只给顶层 url 而没有可用的 formats 高度信息。
     这里补一条「原画」档位，否则面板会 probe 成功却一个可下载项都没有。 */
  if (qualities.length === 0 && info.url && /^https?:\/\//i.test(String(info.url))) {
    const ext = String(info.ext || info.video_ext || '').toLowerCase()
    if (['mp4', 'webm', 'mkv', 'mov', 'm4v', 'flv', 'ts', '3gp'].includes(ext)) {
      let height = shortEdge(info)
      let fps = Number(info.fps) || 0
      // Do not probe a restricted fallback URL before validating its parent and row.
      requireResource(denied,info.url)
      for (const row of info.formats ?? []) if (row?.format_id === info.format_id || row?.url === info.url) verifyTrack(row)
      const st = await probeByStream(String(info.url), '', '', signal).catch(() => null)
      const measured = st?.ok && st.qualities[0]
      if (st?.ok) {
        height = Number(st.qualities?.[0]?.height) || height
        fps = measured.fps || fps
        if (!ytdlpDuration) ytdlpDuration = Number(st.duration) || 0
      }
      qualities.push({
        id: String(info.format_id || 'best'),
        synthetic: !info.format_id,
        width: measured?.width || Number(info.width) || 0,
        pixelHeight: measured?.pixelHeight || Number(info.height) || 0,
        ...forwardMeasurement(measured),
        height,
        fps,
        codec: measured?.codec || codecName(info.vcodec),
        label: height ? `${height}p` : `${ext.toUpperCase()} 原画`,
        size: Number(info.filesize_approx || info.filesize) || 0,
        merge: false,
        silent: st?.ok ? !st.hasAudio : info.acodec === 'none',
        ext: ext === 'webm' ? 'webm' : 'mp4',
      })
    }
  }
  /* 纯音频源（SoundCloud / 播客 / 直链 mp3 等）：没有视频格式，但 tool 的 download mode:"audio" 仍可用。
     不能让 universalProbe 把它当“无素材”丢掉（否则会回退到拿不到音频的浏览器通道）。 */
  if (qualities.length === 0) {
    const list = Array.isArray(info.formats) ? info.formats : []
    hasAudio = list.some((f) => f && f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
    if (!hasAudio && info.url) {
      const ae = String(info.ext || info.video_ext || '').toLowerCase()
      if (['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'wma'].includes(ae)) hasAudio = true
    }
  }
  return bindDetails({
    ok: true,
    source: 'yt-dlp',
    id: String(info.id || ''),
    title: String(info.title || ''),
    uploader: String(info.uploader || info.channel || ''),
    duration: ytdlpDuration,
    platform: detectPlatform(url),
    cover: typeof info.thumbnail === 'string' && !denied(info.thumbnail) ? info.thumbnail : '',
    webpage: String(info.webpage_url || url),
    hasSubtitles: Object.keys(info.subtitles || {}).length || Object.keys(info.automatic_captions || {}).length ? true : undefined,
    hasAudio,
    qualities,
  }, info)
}

/** 直链模式：用 ffprobe 拿到时长与分辨率。 */
async function probeByStream(streamUrl, referer, extraHeaders, signal = null) {
  const ffprobe = await findFfprobe()
  if (!ffprobe) return { ok: false, message: '找不到 ffprobe，无法探测直链' }
  const cfg = await loadConfig()
  const args = ['-v', 'error', '-show_entries', 'format=duration:'+streamEntries, '-of', 'json',
    ...await mediaInput(streamUrl, referer, cfg, extraHeaders), streamUrl]
  const r = await run(ffprobe, args, 60000, null, signal)
  if (r.code !== 0) return { ok: false, message: `ffprobe 探测失败：${cleanError(r.stderr)}` }
  let j
  try { j = JSON.parse(r.stdout) } catch { return { ok: false, message: 'ffprobe 返回非法 JSON' } }
  const vs = (j.streams || []).find(s => s.codec_type === 'video')
  if (!vs?.width || !vs.height) return { ok: false, message: '该直链没有可用的视频轨' }
  const audio = j.streams.find(s=>s.codec_type==='audio')
  const dur = Number(j.format?.duration) || 0
  return {
    ok: true,
    source: 'stream',
    id: `stream-${Date.now()}`,
    title: '（直链视频）',
    uploader: '',
    duration: dur,
    platform: 'stream',
    hasSubtitles: undefined,
    hasAudio: Boolean(audio),
    qualities: [{
      id: 'stream',
      width: Number(vs.width), pixelHeight: Number(vs.height), height: shortEdge(vs),
      ...captureMeasurement(ffprobe,vs,audio ?? null),
      fps: parseFrameRate(vs.avg_frame_rate),
      codec: String(vs.codec_name || ''),
      label: shortEdge(vs) ? shortEdge(vs) + 'p' : '未知',
      size: 0,
      merge: false,
      ext: 'mp4',
    }],
  }
}

function detectPlatform(url) {
  const u = String(url || '').toLowerCase()
  if (u.includes('douyin') || u.includes('iesdouyin')) return 'douyin'
  if (u.includes('bilibili') || u.includes('b23.tv')) return 'bilibili'
  if (u.includes('youtube') || u.includes('youtu.be')) return 'youtube'
  if (u.includes('tiktok')) return 'tiktok'
  if (u.includes('xiaohongshu') || u.includes('xhslink')) return 'xiaohongshu'
  return 'generic'
}

function defaultReferer(url) {
  const p = detectPlatform(url)
  if (p === 'douyin') return 'https://www.douyin.com/'
  if (p === 'bilibili') return 'https://www.bilibili.com/'
  if (p === 'youtube') return 'https://www.youtube.com/'
  if (p === 'tiktok') return 'https://www.tiktok.com/'
  if (p === 'xiaohongshu') return 'https://www.xiaohongshu.com/'
  return ''
}

/** 统一成工具/面板都能吃的 probe 结果 */
function finishUniversal(info) {
  const { assets } = info
  return {
    ok: true,
    source: info.source || 'generic',
    id: String(info.id || info.bvid || info.awemeId || info.noteId || ''),
    title: info.title || '',
    uploader: assets.author || info.up?.name || '',
    duration: Number(info.duration) || 0,
    platform: info.source || detectPlatform(info.webpage || ''),
    cover: info.cover || '',
    hasSubtitles: info.hasSubtitles ?? (details(info)?.video?.video_subtitle_list?.length ? true : undefined),
    hasAudio: Boolean(info.hasAudio),
    webpage: info.webpage || '',
    qualities: assets.videos,
    audios: assets.audios,
    covers: assets.covers,
    images: assets.images,
    avatar: assets.avatar,
    info,
  }
}

function infoFromYtdlp(p, url) {
  const info = {
    source: 'ytdlp',
    id: p.id || '',
    title: p.title || '',
    duration: p.duration || 0,
    cover: p.cover || '',
    webpage: p.webpage || url,
    hasSubtitles: p.hasSubtitles,
    hasAudio: Boolean(p.hasAudio),
    videos: p.qualities,
    audios: [],
    images: [],
    covers: p.cover ? [{ id: 'cover', label: '封面', url: p.cover }] : [],
    up: { name: p.uploader || '', face: '' },
  }
  return bindDetails(decorate(info, 'ytdlp'), details(p))
}

/** 统一探测入口：原生优先 → yt-dlp → 无头浏览器兜底。 */
async function universalProbe(url, signal, access) {
  const cfg = await access.prepareProbe(signal)
  let nativeErr = null
  try {
    let ffprobePath = ''
    try { ffprobePath = await findFfprobe() } catch { /* best effort */ }
    signal.throwIfAborted()
    const info = await nativeProbe(url, { ffprobe: ffprobePath, signal })
    if (info) {
      if (signal?.aborted) return { ok: false, message: '已取消' }
      const a = info.assets || {}
      if ((a.videos?.length || 0) + (a.images?.length || 0) > 0) return finishUniversal(info)
      nativeErr = new Error('原生解析没有返回可下载素材')
    }
  } catch (e) {
    if (signal.aborted || e?.code === 'ABORTED') return { ok: false, message: '已取消' }
    const detail = requestDetail(e)
    if (detail) return { ok: false, message: `解析失败：${detail}` }
    if (e.code === 'INTEGRITY_FAILED') return { ok: false, message: '解析失败：作品数据不完整或格式异常，请重新解析。' }
    if (['SOURCE_MISMATCH', 'SOURCE_RESTRICTED', 'QUALITY_UNVERIFIED', 'MISSING_REQUIRED'].includes(e.code)) {
      if (e.message === 'Source unavailable') return { ok: false, message: `解析失败：${{
        SOURCE_RESTRICTED: '作品访问受限或只提供预览', SOURCE_MISMATCH: '来源与所选作品不符',
        QUALITY_UNVERIFIED: '无法核实画质', MISSING_REQUIRED: '清单缺少必要素材',
      }[e.code]}` }
      return { ok: false, message: `解析失败：${safeText(e.message)}` }
    }
    nativeErr = e
  }
  let ytErr = null
  try {
    if (signal?.aborted) return { ok: false, message: '已取消' }
    const p = await probeByYtdlp(url, cfg, signal)
    if (signal?.aborted) return { ok: false, message: '已取消' }
    if (p.ok && ((p.qualities?.length || 0) > 0 || p.hasAudio)) {
      const info = infoFromYtdlp(p, url)
      return finishUniversal(info)
    }
    ytErr = new Error(p.ok ? 'yt-dlp 没有返回可下载的视频流' : (p.message || 'yt-dlp 解析失败'))
  } catch (e) {
    if (e.code === 'SOURCE_RESTRICTED') return { ok:false, message:'解析失败：来源受限或仅提供预览' }
    ytErr = e
  }
  if (signal?.aborted) return { ok: false, message: '已取消' }
  try {
    const info = await browserProbe(url, cfg, signal)
    if (/页面不见了|访问的页面不存在|404 not found/i.test(String(info.title || ''))) throw new Error('页面不存在或链接已失效')
    if (!info.assets.videos.length && !info.assets.images.length) throw new Error('浏览器未找到视频或图集')
    return finishUniversal(info)
  } catch (e) {
    const parts = [nativeErr?.message, ytErr?.message, e?.message].filter(Boolean)
    return { ok: false, message: `解析失败：${safeText(parts.join(' / ')) || '未知错误'}` }
  }
}

export { defaultReferer, probeByStream, universalProbe }

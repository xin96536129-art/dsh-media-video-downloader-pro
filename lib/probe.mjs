/** Shared source discovery for the panel and the tool. */
import { safeText } from './protocol.mjs'
import { mediaInput } from './media.mjs'
import { buildYtdlpVariants, shortEdge, codecName } from './engines/quality.mjs'
import { parseFrameRate } from './engines/media-meta.mjs'
import { decorate, nativeProbe, browserProbe } from './engines/acquire.mjs'
import { loadConfig, run, cleanError, resolveYtdlp, ytdlpInvocation, ytdlpBaseArgs, findFfprobe } from './runtime.mjs'

async function probeByYtdlp(url, signal = null) {
  const resolved = await resolveYtdlp()
  if (resolved.kind === 'none') {
    return {
      ok: false,
      message: '找不到可用的 yt-dlp：请确认插件 vendor 完整且系统有 Python 3.11+，或在配置里指定 ytdlpPath。',
    }
  }
  const base = await ytdlpBaseArgs()
  const { cmd, args, env } = ytdlpInvocation(resolved, [
    ...base, '--dump-single-json', '--no-playlist', '--', url,
  ])
  const r = await run(cmd, args, 120000, env, signal)
  if (r.code !== 0) {
    return { ok: false, message: `yt-dlp 解析失败：${cleanError(r.stderr) || '未知错误'}` }
  }
  let info
  try {
    info = JSON.parse(r.stdout.trim().split('\n').slice(-1)[0])
  } catch {
    return { ok: false, message: 'yt-dlp 返回的不是合法 JSON' }
  }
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
      // yt-dlp 对直链文件通常不给 duration/height：用 ffprobe 补，避免 understand 只抽 1 帧
      const st = await probeByStream(String(info.url), '', '', signal).catch(() => null)
      if (st?.ok) {
        height = Number(st.qualities?.[0]?.height) || height
        fps = fps || Number(st.qualities?.[0]?.fps) || 0
        if (!ytdlpDuration) ytdlpDuration = Number(st.duration) || 0
      }
      qualities.push({
        id: String(info.format_id || 'best'),
        height,
        fps,
        codec: codecName(info.vcodec),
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
  return {
    ok: true,
    source: 'yt-dlp',
    id: String(info.id || ''),
    title: String(info.title || ''),
    uploader: String(info.uploader || info.channel || ''),
    duration: ytdlpDuration,
    platform: detectPlatform(url),
    cover: String(info.thumbnail || ''),
    webpage: String(info.webpage_url || url),
    hasSubtitles: Boolean(
      (info.subtitles && Object.keys(info.subtitles).length) ||
      Object.keys(info.automatic_captions || {}).length,
    ),
    hasAudio,
    qualities,
  }
}

/** 直链模式：用 ffprobe 拿到时长与分辨率。 */
async function probeByStream(streamUrl, referer, extraHeaders, signal = null) {
  const ffprobe = await findFfprobe()
  if (!ffprobe) return { ok: false, message: '找不到 ffprobe，无法探测直链' }
  const cfg = await loadConfig()
  const args = ['-v', 'error', '-show_entries', 'format=duration:stream=width,height,codec_name,codec_type,avg_frame_rate', '-of', 'json',
    ...await mediaInput(streamUrl, referer, cfg, extraHeaders), streamUrl]
  const r = await run(ffprobe, args, 60000, null, signal)
  if (r.code !== 0) return { ok: false, message: `ffprobe 探测失败：${cleanError(r.stderr)}` }
  let j
  try { j = JSON.parse(r.stdout) } catch { return { ok: false, message: 'ffprobe 返回非法 JSON' } }
  const vs = (j.streams || []).find((s) => Number(s.width) > 0) || {}
  if (!vs.width) return { ok: false, message: '该直链没有可用的视频轨' }
  const dur = Number(j.format?.duration) || 0
  return {
    ok: true,
    source: 'stream',
    id: `stream-${Date.now()}`,
    title: '（直链视频）',
    uploader: '',
    duration: dur,
    platform: 'stream',
    hasSubtitles: false,
    hasAudio: j.streams.some(s => s.codec_type === 'audio'),
    qualities: [{
      id: 'stream',
      width: Number(vs.width) || 0, height: shortEdge(vs),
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

function nativeHeaders(source) {
  if (source === 'bilibili') return { referer: 'https://www.bilibili.com/', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' }
  if (source === 'douyin') return { referer: 'https://www.douyin.com/', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
  if (source === 'xhs') return { referer: 'https://www.xiaohongshu.com/', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' }
  return { referer: '', ua: '' }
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
    hasSubtitles: Boolean(info.hasSubtitles),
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
    hasSubtitles: p.hasSubtitles || false,
    hasAudio: Boolean(p.hasAudio),
    videos: p.qualities,
    audios: [],
    images: [],
    covers: p.cover ? [{ id: 'cover', label: '封面', url: p.cover }] : [],
    up: { name: p.uploader || '', face: '' },
  }
  return decorate(info, 'ytdlp')
}

/** 统一探测入口：原生优先 → yt-dlp → 无头浏览器兜底。 */
async function universalProbe(url, signal, access) {
  const cfg = await access.prepareProbe(signal)
  let nativeErr = null
  try {
    let ffprobePath = ''
    try { ffprobePath = await findFfprobe() } catch { /* best effort */ }
    signal.throwIfAborted()
    const info = await nativeProbe(url, { ffprobe: ffprobePath })
    if (info) {
      if (signal?.aborted) return { ok: false, message: '已取消' }
      const a = info.assets || {}
      if ((a.videos?.length || 0) + (a.images?.length || 0) > 0) return finishUniversal(info)
      nativeErr = new Error('原生解析没有返回可下载素材')
    }
  } catch (e) {
    nativeErr = e
  }
  let ytErr = null
  try {
    if (signal?.aborted) return { ok: false, message: '已取消' }
    const p = await probeByYtdlp(url, signal)
    if (signal?.aborted) return { ok: false, message: '已取消' }
    if (p.ok && ((p.qualities?.length || 0) > 0 || p.hasAudio)) {
      const info = infoFromYtdlp(p, url)
      return finishUniversal(info)
    }
    ytErr = new Error(p.ok ? 'yt-dlp 没有返回可下载的视频流' : (p.message || 'yt-dlp 解析失败'))
  } catch (e) {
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

export { defaultReferer, nativeHeaders, probeByStream, universalProbe }

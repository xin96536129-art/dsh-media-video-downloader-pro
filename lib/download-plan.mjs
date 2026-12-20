import { chooseVariantByPreset, findPickedVideo, hasVideoPick, qualityFileTag } from './engines/quality.mjs'
import { webUrl } from './media.mjs'

const present = id => id !== undefined && id !== null && id !== ''

export function audioAvailable(info) {
  const assets = info.assets || info
  if (info.source === 'bilibili') return Boolean(assets.audios?.length)
  return info.source === 'ytdlp' && Boolean(info.hasAudio || assets.videos?.some(v => !v.silent))
}

// Keep the panel, tool preview and executor in agreement even for a silent DASH video.
export function needsMux(source, video, audios) {
  return source === 'bilibili' ? Boolean(audios?.length) : Boolean(video.merge)
}

function selectPictures(list = [], ids, all) {
  if (ids != null && !Array.isArray(ids)) throw new Error('所选图片已失效，请重新解析')
  const selected = new Set(ids)
  const pictures = []
  for (const { id, label, url } of list) {
    if ((all && !ids?.length) || selected.delete(id)) pictures.push(Object.freeze({ id, label, url }))
  }
  if (selected.size) throw new Error('所选图片已失效，请重新解析')
  return Object.freeze(pictures)
}

function selectVideo(videos, { pick, mode, variantId, preset = 'highest' }) {
  if (pick) {
    if (!hasVideoPick(pick)) return null
    const video = findPickedVideo(videos, pick)
    if (!video) throw new Error('所选画质不存在或已过期，请重新解析')
    return video
  }
  if (mode === 'audio' || (!videos.length && !present(variantId))) return null
  const video = chooseVariantByPreset(videos, preset, variantId)
  if (!video) throw new Error(present(variantId) ? '所选 variantId 已失效，请重新解析' : '没有符合预设上限的画质')
  return video
}

// Private, short-lived data only. Never put the plan (including signed URLs) on a job,
// in history or in a response. Snapshot only selected fields, not mutable probe objects.
const backups = track => Object.freeze([...(track.backups || [])])
export function createDownloadPlan(info, args = {}) {
  const { source } = info
  if (!['bilibili', 'douyin', 'xhs', 'ytdlp', 'browser', 'stream'].includes(source)) throw new Error('不支持的下载来源')
  const { mode = 'video', pick } = args
  if (mode !== 'video' && mode !== 'audio') throw new Error('mode 只支持 video 或 audio')
  if (pick != null && (typeof pick !== 'object' || Array.isArray(pick))) throw new Error('下载选项格式错误')
  if (mode === 'audio' && present(args.variantId)) throw new Error('仅音频模式不能指定视频 variantId')
  if (pick && (mode === 'audio' || present(args.variantId) || present(args.preset) || present(args.audioId))) {
    throw new Error('请勿混用面板 pick 和工具的选流参数')
  }
  const assets = info.assets || info
  const videos = assets.videos || info.qualities || []
  const v = selectVideo(videos, args)
  const direct = source === 'stream'
  const audioUrl = String(args.audioUrl || '').trim()
  if (!direct && (audioUrl || String(args.streamUrl || '').trim())) throw new Error('仅直链下载支持 streamUrl 和 audioUrl')
  const videoUrl = direct ? String(args.streamUrl || '').trim() : v?.url
  if (direct) {
    if (!v) throw new Error('直链下载需要视频轨')
    webUrl(videoUrl, '视频')
    if (audioUrl) webUrl(audioUrl, '音频')
  }
  const video = v ? Object.freeze({
    id: v.id, qn: v.qn, label: v.label, groupLabel: v.groupLabel, fps: v.fps, codec: v.codec,
    bandwidth: v.bandwidth, ext: v.ext, url: videoUrl, backups: backups(v),
    merge: direct ? Boolean(audioUrl) : needsMux(source, v, assets.audios),
  }) : null
  const wantsAudio = pick ? Boolean(pick.audio || pick.audioMp3) : mode === 'audio'
  if (wantsAudio && !audioAvailable(info)) throw new Error('该作品没有可下载的音轨或不支持 MP3')
  if (wantsAudio && video && source !== 'bilibili') throw new Error('仅 B 站支持同时另存音轨，请单独下载音频')
  const audioId = present(args.audioId) ? args.audioId : pick?.audioId
  const tracks = assets.audios || []
  const a = present(audioId) ? tracks.find(t => String(t.id) === String(audioId)) : tracks[0]
  if (present(audioId) && (!a || source !== 'bilibili' || !(video || wantsAudio))) throw new Error('所选音轨已失效或不适用，请重新解析')
  const audio = audioUrl ? Object.freeze({ url: audioUrl }) : source === 'bilibili' && a && (video || wantsAudio)
    ? Object.freeze({ id: a.id, url: a.url, backups: backups(a), label: a.label, kbps: a.kbps }) : null
  const audioFormat = !wantsAudio ? '' : (source === 'ytdlp' || !pick || pick.audioMp3) ? 'mp3' : 'm4a'

  const images = selectPictures(assets.images, pick?.imageIds, !pick && !video && !wantsAudio)
  const allCovers = Boolean(args.cover || pick?.cover)
  const covers = selectPictures(assets.covers, pick?.coverIds, allCovers)
  const author = assets.author || info.up?.name || ''
  const avatar = pick?.avatar ? assets.avatar || info.up?.face : ''
  if ((allCovers && !covers.length) || (pick?.avatar && !avatar)) throw new Error('缺少所选封面或头像')
  if (!video && !audioFormat && !images.length && !covers.length && !avatar) throw new Error('未选中可下载素材；纯音频请指定 mode="audio"')
  return Object.freeze({
    source, title: info.title || '视频',
    id: ({ bilibili: info.bvid, douyin: info.awemeId, xhs: info.noteId })[source] ?? info.id,
    duration: info.duration, page: info.page, pageCount: info.pageCount,
    video, audio, audioFormat, multiple: videos.length > 1,
    quality: videos.length > 1 && video ? qualityFileTag(video) : '',
    artwork: Object.freeze({ images, covers, avatar, author }),
    referer: direct ? args.referer : info.headers?.referer || info.headers?.Referer,
  })
}

/** Finalize once, after executable discovery. Only Bilibili can save both tracks without a muxer. */
export function bindFfmpeg(plan, ffmpeg) {
  if (!ffmpeg) {
    if (plan.audioFormat === 'mp3') throw new Error('转 MP3 需要 FFmpeg')
    if (plan.source === 'stream') throw new Error('找不到 ffmpeg，无法合并直链')
    if (plan.video?.merge && plan.source !== 'bilibili') throw new Error('所选画质需要 FFmpeg 合并音轨')
  }
  return Object.freeze({ ...plan, ffmpeg, split: !ffmpeg && Boolean(plan.video?.merge) })
}

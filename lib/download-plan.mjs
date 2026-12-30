import { checkNativeAccess, chooseVariantByPreset, extractedSidecars, findPickedVideo, freezeSelection, hasVideoPick, qualityFileTag, requireResource, selectionKey, soundtrack,
  validFormatId, verifyEmbedded, verifyHighest, verifyTrack } from './engines/quality.mjs'
import { webUrl } from './media.mjs'
import { forwardMeasurement } from './engines/media-meta.mjs'
import { candidates, details, edition } from './sources/manifest.mjs'
import { selectDouyinOriginal } from './sources/douyin-pin.mjs'

const present = id => id !== undefined && id !== null && id !== ''

export function audioAvailable(info) {
  const assets = info.assets || info
  if (info.source === 'bilibili') return Boolean(assets.audios?.length)
  if (info.source !== 'ytdlp') return false
  // When yt-dlp supplied a format catalog, only offer MP3 if that catalog
  // identifies an audio-capable row. A measured progressive file with unknown
  // codec metadata must not advertise an extraction the strict plan cannot pin.
  const raw = details(info)
  if (raw?.formats?.length) return raw.formats.some(f => f?.acodec && f.acodec !== 'none')
  return Boolean(info.hasAudio || assets.videos?.some(v => !v.silent))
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

function selectVideo({ videos, highest }, { pick, mode, variantId, preset = 'highest' }) {
  if (pick) {
    if (!hasVideoPick(pick)) return null
    const video = findPickedVideo(videos, pick)
    if (!video) throw new Error('所选画质不存在或已过期，请重新解析')
    return video
  }
  if (mode === 'audio' || (!videos.length && !present(variantId))) return null
  const video = preset === 'highest' && !present(variantId) ? highest : chooseVariantByPreset(videos, preset, variantId)
  if (!video) throw new Error(present(variantId) ? '所选 variantId 已失效，请重新解析' : '没有符合预设上限的画质')
  return video
}

// Private, short-lived data only. Never put the plan (including signed URLs) on a job,
// in history or in a response. Snapshot only selected fields, not mutable probe objects.
const backups = track => Object.freeze([...(track.backups || [])])
// Native asset sizes come from the selected DASH/XHS row or a Douyin preflight.
// Never use the panel's bitrate estimate or yt-dlp's mixed filesize/approximation.
const nativeBytes = (source, { size }) => ['bilibili', 'xhs', 'douyin'].includes(source)
  && Number.isSafeInteger(size) && size > 0 ? size : undefined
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
  const catalog = candidates(info)
  const { videos } = catalog
  const v = selectVideo(catalog, args)
  const direct = source === 'stream'
  const audioUrl = String(args.audioUrl || '').trim()
  if (!direct && (audioUrl || String(args.streamUrl || '').trim())) throw new Error('仅直链下载支持 streamUrl 和 audioUrl')
  const videoUrl = direct ? String(args.streamUrl || '').trim() : v?.url
  if (direct) {
    if (!v) throw new Error('直链下载需要视频轨')
    webUrl(videoUrl, '视频')
    if (audioUrl) webUrl(audioUrl, '音频')
  }
  const wantsAudio = pick ? Boolean(pick.audio || pick.audioMp3) : mode === 'audio'
  const raw = source === 'ytdlp' && details(info)
  if (raw) verifyTrack(raw)
  const formats = Array.isArray(raw?.formats) && raw.formats.length ? raw.formats : raw?.format_id ? [raw] : []
  let work, embedded, videoRow
  if (source === 'ytdlp' && (v || wantsAudio)) {
    if (raw?.id != null && raw.id !== '') {
      work = String(raw.id)
      if (work !== String(info.id) || !work.isWellFormed() || work.length > 256 || /[\x00-\x1f\x7f?\\]|:\/\/|(?:token|cookie|signature)=/i.test(work)) {
        throw new Error('无法安全固定该作品标识，请重新解析')
      }
    }
    if (v && !validFormatId(v.id)) throw new Error('无效的 yt-dlp 画质 ID，请重新解析')
    if (v && formats.length) {
      const rows = formats.filter(f => f?.format_id === v.id)
      if (rows.length !== 1 || rows[0].vcodec === 'none') throw new Error('无效或重复的 yt-dlp 画质 ID，请重新解析')
      videoRow = rows[0]
      verifyTrack(videoRow)
      if (videoRow.acodec) embedded = videoRow.acodec !== 'none'
      if (!pick && !present(args.variantId)) {
        if (!args.preset || args.preset === 'highest') verifyHighest(videoRow, formats)
        verifyEmbedded(videoRow, formats)
      }
    }
  }
  const sound = (wantsAudio || v?.merge) && formats.length ? soundtrack(formats, wantsAudio) : null
  if (raw && !sound && (v?.merge || (wantsAudio && raw.formats?.length))) throw new Error('无法固定所选画质的音轨，请重新解析')
  const soundId = sound?.format_id
  let evidence
  if (raw && (v || wantsAudio)) {
    const rows = [videoRow, sound].filter(Boolean)
    const main = embedded && !pick && !present(args.variantId)
    const policy = sound ? (wantsAudio ? 'audio' : 'split') : (main ? 'embedded' : null)
    evidence = freezeSelection(raw, rows.length ? rows : [raw], policy)
  }
  const video = v ? Object.freeze({
    ...forwardMeasurement(v),
    id: v.id, qn: v.qn, label: v.label, groupLabel: v.groupLabel, fps: v.fps, codec: v.codec,
    bandwidth: v.bandwidth, ext: v.ext, url: videoUrl, backups: backups(v), bytes: nativeBytes(source, v),
    ...(soundId && { audioId: soundId, audioExt: sound.ext }),
    ...(work && { work }), ...(embedded != null && { embedded }),
    ...(evidence && { [selectionKey]:evidence }),
    ...(v.synthetic && { synthetic: true }),
    merge: direct ? Boolean(audioUrl) : needsMux(source, v, assets.audios),
  }) : null
  if (wantsAudio && !audioAvailable(info)) throw new Error('该作品没有可下载的音轨或不支持 MP3')
  if (wantsAudio && video && source !== 'bilibili') throw new Error('仅 B 站支持同时另存音轨，请单独下载音频')
  const audioId = present(args.audioId) ? args.audioId : pick?.audioId
  const tracks = catalog.audios
  const matches = present(audioId) && tracks.filter(t => String(t.id) === String(audioId))
  const a = matches ? (matches.length === 1 ? matches[0] : null) : tracks[0]
  if (present(audioId) && (!a || source !== 'bilibili' || !(video || wantsAudio))) throw new Error('所选音轨已失效或不适用，请重新解析')
  const audio = audioUrl ? Object.freeze({ url: audioUrl }) : source === 'bilibili' && a && (video || wantsAudio)
    ? Object.freeze({ id: a.id, url: a.url, backups: backups(a), bytes: nativeBytes(source, a),
      label: a.label, kbps: a.kbps, ...(a.codec && { codec:a.codec }) }) : null
  const audioFormat = !wantsAudio ? '' : (source === 'ytdlp' || !pick || pick.audioMp3) ? 'mp3' : 'm4a'

  const images = selectPictures(catalog.images, pick?.imageIds, !pick && !video && !wantsAudio)
  const allCovers = Boolean(args.cover || pick?.cover)
  const covers = selectPictures(catalog.covers, pick?.coverIds, allCovers)
  const author = assets.author || info.up?.name || ''
  const avatar = pick?.avatar ? assets.avatar || info.up?.face : ''
  const denied = raw ? extractedSidecars(raw) : checkNativeAccess(source,details(info))
  if (denied) {
    for (const row of [...images,...covers,v,videoRow,sound]) requireResource(denied,row?.url)
    requireResource(denied,avatar)
  }
  if (source === 'douyin' && video) selectDouyinOriginal(info, video)
  if ((allCovers && !covers.length) || (pick?.avatar && !avatar)) throw new Error('缺少所选封面或头像')
  if (!video && !audioFormat && !images.length && !covers.length && !avatar) throw new Error('未选中可下载素材；纯音频请指定 mode="audio"')
  const items = images.map(i => ({ kind: 'image', id: i.id }))
  if (video || wantsAudio) items.unshift({ kind: video ? 'video' : 'audio', id: video?.id,
    object: video || audio, audio: video && audio,
    ...(evidence && { quality:evidence }),
    audioId: audio?.id ?? soundId, audioState: (audio || soundId) && video ? 'separate' : v?.silent ? 'absent' : 'inspect' })
  const manifest = edition({ ...catalog, items, cover: covers[0], version: [info.version, info.cid, covers.map(c => c.id)] }, 'save')
  return Object.freeze({
    source, title: info.title || '视频', manifest,
    id: catalog.sourceId,
    duration: info.duration, page: info.page, pageCount: info.pageCount,
    ...(wantsAudio && evidence && { soundTrack: Object.freeze({ work, id: soundId, [selectionKey]:evidence,
      embedded: Boolean(sound?.vcodec && sound.vcodec !== 'none') }) }),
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

/**
 * 画质候选的共享纯函数（无网络、无状态，便于单测）。
 *
 * 统一模型：每个候选流是一个 video variant：
 *   id       —— 唯一流 ID（下载时 pick.videoId 用它精确定位）
 *   qn       —— 档位/分辨率 ID（兼容旧 pick.videoQn；同组共享）
 *   group    —— 面板主画质卡的分组键（同组共享）
 *   groupLabel —— 主卡标题（分辨率优先，如 1080P 高清 / 1080P 原画 · 156.2 MB）
 *   fps / codec / height / bandwidth / size / vip / merge / ext
 */

export function codecRank(vcodec) {
  const c = String(vcodec ?? '')
  if (/^avc1/i.test(c)) return 0
  if (/^hev1|^hvc1/i.test(c)) return 1
  if (/^vp0?9/i.test(c)) return 2
  if (/^av01/i.test(c)) return 3
  return 4
}

const CODEC_NAMES = ['H.264', 'H.265', 'VP9', 'AV1', '其他']

export function codecName(vcodec) {
  return CODEC_NAMES[codecRank(vcodec)] || '其他'
}

export function sizeOf(f) {
  return Number(f?.filesize) || Number(f?.filesize_approx) || 0
}

export function heightLabel(height) {
  const h = Number(height) || 0
  if (h >= 4320) return '8K'
  if (h >= 2880) return '5K'
  if (h >= 2160) return '4K'
  if (h >= 1440) return '2K'
  if (h >= 1080) return '1080P'
  if (h >= 720) return '720P'
  return h ? `${h}P` : '视频'
}

/**
 * 把 yt-dlp 返回的 formats 展开为全部有意义的视频候选（不再每个高度只留一条）。
 * 每个高度内按 帧率↓ → 编码兼容度(AVC>HEVC>VP9>AV1) → 体积↓ 排序；重复的 fps+codec+ext 去重。
 * 以每条流的短边分组；没有独立音轨时优先该档的有声合流，静音源仍可直下。
 */
export function buildYtdlpVariants(info) {
  const formats = Array.isArray(info?.formats) ? info.formats : []
  const hasAudio = f => Boolean(f?.acodec && f.acodec !== 'none')
  const separate = formats.some(f => hasAudio(f) && (!f.vcodec || f.vcodec === 'none'))
  const byHeight = new Map()
  for (const f of formats) {
    if (!f?.vcodec || f.vcodec === 'none' || !String(f.format_id ?? '').trim()) continue
    const h = shortEdge(f)
    if (!h) continue
    if (!byHeight.has(h)) byHeight.set(h, [])
    byHeight.get(h).push(f)
  }

  const out = []
  const heights = [...byHeight.keys()].sort((a, b) => b - a)
  for (const resHeight of heights) {
    const all = byHeight.get(resHeight)
    const preferred = all.filter(f => hasAudio(f) !== separate)
    const group = (preferred.length ? preferred : all).sort((a, b) => {
      const fa = Number(a.fps) || 0
      const fb = Number(b.fps) || 0
      if (fb !== fa) return fb - fa
      const ra = codecRank(a.vcodec)
      const rb = codecRank(b.vcodec)
      if (ra !== rb) return ra - rb
      return sizeOf(b) - sizeOf(a)
    })
    const seen = new Set()
    const resLabel = heightLabel(resHeight)
    for (const f of group) {
      const fps = Number(f.fps) || 0
      const codec = codecName(f.vcodec)
      const ext = f.ext === 'webm' ? 'webm' : 'mp4'
      const key = `${fps}|${codec}|${ext}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        id: String(f.format_id),
        qn: resHeight,
        group: `ytdlp:${resHeight}`,
        groupLabel: resLabel,
        label: resLabel,
        width: Number(f.width) || 0,
        height: resHeight,
        fps,
        codec,
        size: sizeOf(f),
        merge: separate && !hasAudio(f),
        silent: !separate && f.acodec === 'none',
        ext,
        bandwidth: 0,
        vip: false,
        url: '',
        backups: [],
      })
    }
  }
  return out
}

/** 是否有视频选择（新 pick.videoId 或旧 pick.videoQn 任一个存在即可）。 */
export function hasVideoPick(pick) {
  const p = pick || {}
  return (p.videoId !== undefined && p.videoId !== null && p.videoId !== '')
    || (p.videoQn !== undefined && p.videoQn !== null && p.videoQn !== '')
}

/**
 * 按 pick 找所选候选：优先唯一 videoId（显式给了但不存在时失败关闭，返回 null）；
 * 其次旧 videoQn（精确 -> 不高于该档中最高的一档）；无选择时回退首项。
 * 无候选返回 null。空 pick 仍返回推荐首项，供旧调用方使用。
 */
export function findPickedVideo(videos, pick) {
  const list = Array.isArray(videos) ? videos : []
  if (!list.length) return null
  const p = pick || {}
  const vid = p.videoId
  if (vid !== undefined && vid !== null && vid !== '') {
    return list.find((v) => String(v.id) === String(vid)) || null
  }
  const qn = p.videoQn
  if (qn !== undefined && qn !== null && qn !== '') {
    const byQn = list.find((v) => String(v.qn) === String(qn))
    if (byQn) return byQn
    const numeric = Number(qn)
    if (Number.isFinite(numeric)) {
      let byCap = null
      let capQn = -Infinity
      for (const v of list) {
        const q = Number(v.qn ?? v.height)
        if (Number.isFinite(q) && q <= numeric && q > capQn) { byCap = v; capQn = q }
      }
      if (byCap) return byCap
    }
    return null
  }
  return list[0]
}

/**
 * 按 preset / variantId 选择一个候选。`preset` 是上限（不静默升级）：
 * highest 取推荐顺序首个；fhd/hd/sd 取首个 height<=上限的候选；无满足项返回 null。
 * 显式 variantId 优先，未命中返回 null。
 */
export function chooseVariantByPreset(videos, preset = 'highest', variantId = '') {
  const list = Array.isArray(videos) ? videos : []
  if (!list.length) return null
  if (variantId !== undefined && variantId !== null && variantId !== '') {
    return list.find((v) => String(v.id) === String(variantId)) || null
  }
  if (preset === 'highest') return list[0]
  const caps = { fhd: 1080, hd: 720, sd: 480 }
  if (!Object.hasOwn(caps, preset)) return null
  for (const v of list) {
    const h = shortEdge(v)
    if (h > 0 && h <= caps[preset]) return v
  }
  return null
}

export function shortEdge({ width, height }) {
  const w = Number(width), h = Number(height)
  if (!Number.isFinite(h) || h <= 0) return 0
  return Number.isFinite(w) && w > 0 ? Math.min(w, h) : h
}

/** 为多画质/多变体下载生成可读且稳定的文件名片段（不含路径非法字符）。 */
export function qualityFileTag(v) {
  if (!v) return ''
  const parts = []
  const name = String(v.groupLabel || v.label || '').trim()
  if (name) parts.push(name)
  if (Number(v.fps) > 0) parts.push(`${v.fps}fps`)
  if (v.codec) parts.push(String(v.codec))
  if (Number(v.bandwidth) > 0) parts.push(`${Math.round(Number(v.bandwidth) / 1000)}kbps`)
  return parts.join(' ').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
}

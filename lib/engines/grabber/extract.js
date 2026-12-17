/**
 * 从 HTML / JSON 里挖媒体地址。
 *
 * 思路：抖音、小红书这类站点把真正的播放地址放在自己的签名接口 JSON 里，
 * 页面结构和字段名常变，所以这里不写死路径，而是递归遍历 JSON，
 * 按「字段名 + URL 形态」判断是视频、音频还是图片，再按可信度排序。
 */

const HTTP_URL = /^https?:\/\//i

/** 明显的站点 UI 资源，收进来只会污染结果。 */
const BAD_URL =
  /(^data:|^blob:|favicon|twemoji|emblem-|sprite\.|\.svg(\?|$)|100x100|aweme-avatar|\/avatar\/|uuu_265\.mp4|douyin-pc-web\/uuu|douyinDefault|download-guide|black-block|blackBg|jxWeakBtn|passport-fe|image-cut-tos|pcweb_cover|WEBBPC_RELATED|sc=cover|sc=origin_cover|douyinstatic|bytednsdoc|douyin_pc_client|pc_client)/i

const STRONG_VIDEO_KEY = /^(play_addr|playaddr|play_url|playurl|play_addr_h264|masterurl|master_url|streamurl|stream_url|videourl|video_url|downloadaddr|download_addr|photourl|photo_url|srcnomark|src_no_mark)$/i
const STRONG_IMAGE_KEY = /^(urldefault|url_default|urlnormal|url_normal|originurl|origin_url|images?|imagelist|image_list)$/i
const WEAK_KEY = /^(url_list|urllist|urls?|src|stream|sources?|bitrateinfo|bit_rate)$/i

function isNoise(url) {
  if (!HTTP_URL.test(url)) return true
  if (url.length > 4096) return true
  return BAD_URL.test(url)
}

function kindOf(url, key) {
  const u = String(url).toLowerCase()
  const k = String(key || '').toLowerCase()
  if (/\.mp3(\?|$)|media-audio|mime_type=audio|\.m4a(\?|$)/.test(u)) return 'audio'
  if (/\.m3u8|\.mpd(\?|$)/.test(u)) return 'video-hls'
  if (/\.mp4|\.webm|\.mov(\?|$)|douyinvod|bytecdn|zjcdn|\/video\/tos\/|media-video|bos-.*video/.test(u)) return 'video'
  if (/\.(jpe?g|png|webp|gif|avif|heic|bmp)(\?|$)|douyinpic|xhscdn|hdslb\.com\/bfs|weibocdn/.test(u)) return 'image'
  if (STRONG_VIDEO_KEY.test(k) || /play|video|master|stream/.test(k)) return 'video'
  if (STRONG_IMAGE_KEY.test(k) || /image|img|pic/.test(k)) return 'image'
  return 'unknown'
}

function scoreOf(url, key, kind, depth) {
  let score = 0
  if (STRONG_VIDEO_KEY.test(key) || STRONG_IMAGE_KEY.test(key)) score += 6
  else if (WEAK_KEY.test(key)) score += 3
  if (kind === 'video' && /\.mp4(\?|$)/.test(url)) score += 2
  if (/1080|1440|2160/.test(url)) score += 1
  if (kind === 'image' && /~noop|\/origin\//.test(url)) score += 3
  score -= Math.min(4, depth) * 0.25
  return score
}

function dedupeKey(url) {
  try {
    const u = new URL(url)
    let pathname = u.pathname
    const tilde = pathname.indexOf('~tplv-')
    if (tilde > 0) pathname = pathname.slice(0, tilde)
    return u.hostname + pathname
  } catch {
    return url
  }
}

/** 递归遍历任意 JSON，产出带分数的媒体候选。 */
export function mediaFromJson(root, opts = {}) {
  const maxNodes = opts.maxNodes || 80000
  const found = []
  const seen = new Set()
  let nodes = 0

  const visit = (node, key, depth) => {
    if (node == null || nodes > maxNodes || depth > 16) return
    if (typeof node === 'string') {
      nodes += 1
      const value = node.trim()
      if (isNoise(value)) return
      const kind = kindOf(value, key)
      if (kind === 'unknown') return
      const id = dedupeKey(value)
      if (seen.has(id)) return
      seen.add(id)
      found.push({ url: value, kind, key: String(key || ''), score: scoreOf(value, key, kind, depth) })
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, key, depth + 1)
      return
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) visit(v, k, depth + 1)
    }
  }

  visit(root, '', 0)
  return found
}

/** 从 HTML 里抽 og:video / og:image / <video src> / 内嵌 JSON 状态块。 */
export function mediaFromHtml(html, opts = {}) {
  const text = String(html || '')
  const out = []

  const metaContent = (prop) => {
    const res = []
    const re = new RegExp(
      `<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']+)["']`,
      'gi',
    )
    for (const m of text.matchAll(re)) res.push(m[1])
    const re2 = new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${prop}["']`,
      'gi',
    )
    for (const m of text.matchAll(re2)) res.push(m[1])
    return res
  }

  const push = (url, kind, key) => {
    const value = String(url || '').trim().replace(/&amp;/g, '&')
    if (isNoise(value)) return
    out.push({ url: value, kind, key, score: scoreOf(value, key, kind, 1) })
  }

  for (const u of metaContent('og:video')) push(u, 'video', 'og:video')
  for (const u of metaContent('og:video:url')) push(u, 'video', 'og:video')
  for (const u of metaContent('og:video:secure_url')) push(u, 'video', 'og:video')
  for (const u of metaContent('twitter:player:stream')) push(u, 'video', 'og:video')
  for (const u of metaContent('og:image')) push(u, 'image', 'og:image')
  for (const u of metaContent('twitter:image')) push(u, 'image', 'og:image')

  for (const m of text.matchAll(/<(?:video|source)[^>]+src=["']([^"']+)["']/gi)) push(m[1], 'video', 'video')

  for (const m of text.matchAll(/https?:\\?\/\\?\/[^"'\\\s<>]+?\.mp4[^"'\\\s<>]*/gi)) {
    push(m[0].replace(/\\\//g, '/'), 'video', 'raw-mp4')
  }

  // 常见的内嵌状态块：先切出 JSON，再交给 JSON 遍历器
  const markers = [
    '__INITIAL_STATE__',
    '__APOLLO_STATE__',
    '__UNIVERSAL_DATA_FOR_REHYDRATION__',
    '__NEXT_DATA__',
    'RENDER_DATA',
    '_ROUTER_DATA',
  ]
  for (const marker of markers) {
    for (const block of jsonBlocks(text, marker, 3)) {
      let data = block
      if (marker === 'RENDER_DATA') {
        try {
          data = decodeURIComponent(block)
        } catch {
          /* 不是 URL 编码就按原样解析 */
        }
      }
      try {
        out.push(...mediaFromJson(JSON.parse(data), opts))
      } catch {
        /* 解析不了就跳过 */
      }
    }
  }

  return out
}

/** 在文本里找 `marker` 后面紧跟的平衡 JSON 对象，最多取 limit 个。 */
export function jsonBlocks(text, marker, limit = 2) {
  const blocks = []
  let from = 0
  while (blocks.length < limit) {
    const at = text.indexOf(marker, from)
    if (at < 0) break
    from = at + marker.length
    const start = text.indexOf('{', from)
    if (start < 0) break
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          blocks.push(text.slice(start, i + 1))
          from = i + 1
          break
        }
      }
    }
  }
  return blocks
}

/** 去重、过滤、排序，返回按种类分组的候选列表。 */
export function rankMedia(candidates) {
  const seen = new Set()
  const videos = []
  const images = []
  const audios = []
  for (const item of candidates) {
    if (!item || !item.url) continue
    const id = dedupeKey(item.url)
    if (seen.has(id)) continue
    seen.add(id)
    const entry = { url: item.url, score: item.score || 0, key: item.key || '' }
    if (item.kind === 'video' || item.kind === 'video-hls') videos.push(entry)
    else if (item.kind === 'image') images.push(entry)
    else if (item.kind === 'audio') audios.push(entry)
  }
  const byScore = (a, b) => b.score - a.score
  return { videos: videos.sort(byScore), images: images.sort(byScore), audios: audios.sort(byScore) }
}

export { dedupeKey }

/** 给平台适配层复用的噪声判断：明显的头像 / UI 资源不算作品媒体。 */
export function isNoiseUrl(url) {
  return isNoise(String(url || ''))
}
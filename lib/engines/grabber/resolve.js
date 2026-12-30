/**
 * 解析编排：分享文本 → 平台 → 媒体候选（视频 / 图片）。
 *
 * 两条通道：
 *   1. 纯 HTTP：B 站接口、微博接口、通用 og:video / og:image。快、省资源。
 *   2. 无头浏览器：抖音、小红书这类页面必须让页面自己跑完签名请求，
 *      我们在旁边捡它吐回来的 JSON（里面就有 progressive mp4 与图集地址）。
 */
import { capturePage } from './browser.js'
import { isNoiseUrl, mediaFromHtml, mediaFromJson, rankMedia } from './extract.js'
import { extractUrl, fetchJson, fetchText, follow, originOf } from './http.js'
import { BROWSER_FIRST, detectPlatform, extractId, PLATFORM_LABEL } from './platforms.js'

const H264 = /h264|avc/i

/* ------------------------------ 抖音细节解析 ------------------------------ */

function pickImageUrl(image) {
  const lists = [image?.url_list, image?.download_url_list].filter(Array.isArray)
  for (const list of lists) {
    const urls = list.filter((u) => typeof u === 'string' && /^https?:/i.test(u) && !isNoiseUrl(u))
    if (!urls.length) continue
    return urls.find((u) => u.includes('~noop')) || urls[urls.length - 1] || urls[0]
  }
  return ''
}

function pickDouyinVideo(video) {
  if (!video || typeof video !== 'object') return ''
  const rates = Array.isArray(video.bit_rate) ? video.bit_rate : []
  const scored = []
  for (const rate of rates) {
    const list = rate?.play_addr?.url_list
    if (!Array.isArray(list) || !list.length) continue
    const url = list.find((u) => typeof u === 'string' && /^https?:/i.test(u))
    if (!url) continue
    const hevc = rate.is_bytevc1 === 1 || rate.is_h265 === 1
    scored.push({ url, score: Number(rate.bit_rate) || 0, hevc })
  }
  if (scored.length) {
    scored.sort((a, b) => (a.hevc === b.hevc ? b.score - a.score : a.hevc ? 1 : -1))
    return scored[0].url
  }
  for (const key of ['play_addr', 'play_addr_h264', 'download_addr', 'play_addr_lowbr']) {
    const list = video[key]?.url_list
    if (Array.isArray(list)) {
      const url = list.find((u) => typeof u === 'string' && /^https?:/i.test(u))
      if (url) return url
    }
  }
  return ''
}

/** 封面用的第一个地址：封面本身带 cover 标记，不能过作品图那套噪声过滤。 */
function firstUrl(value) {
  const list = value && Array.isArray(value.url_list) ? value.url_list : []
  return list.find((url) => typeof url === 'string' && /^https?:/i.test(url)) || ''
}

/** 在任意 JSON 里收集所有“作品对象”（带 aweme_id 且有 video / images）。 */
function collectAwemes(root, out, depth = 0) {
  if (!root || typeof root !== 'object' || depth > 10 || out.length > 300) return
  if (Array.isArray(root)) {
    for (const item of root) collectAwemes(item, out, depth + 1)
    return
  }
  if (typeof root.aweme_id === 'string' && (root.video || Array.isArray(root.images))) {
    out.push(root)
    return
  }
  for (const value of Object.values(root)) {
    if (value && typeof value === 'object') collectAwemes(value, out, depth + 1)
  }
}

/**
 * 从页面自带的已签名接口里取出标题、作者、视频或图集。
 * 抖音页面上还混着「相关推荐」「用户作品列表」等大量别的作品，
 * 所以只要能拿到目标 id，就只认 id 完全一致的那一条，避免下错片子。
 */
function parseDouyinDetail(jsonBodies, wantedId) {
  const awemes = []
  for (const body of jsonBodies) {
    let data
    try {
      data = JSON.parse(body.text)
    } catch {
      continue
    }
    collectAwemes(data, awemes)
    if (awemes.length > 300) break
  }
  if (!awemes.length) return null

  const wanted = String(wantedId || '')
  const aweme = wanted ? awemes.find((item) => String(item.aweme_id) === wanted) : awemes[0]
  if (!aweme) return null

  const title = String(aweme.desc || '').trim()
  const author = String(aweme.author?.nickname || '').trim()
  const images = Array.isArray(aweme.images) ? aweme.images : []
  if (images.length) {
    const urls = images.map(pickImageUrl).filter(Boolean)
    if (urls.length) return { id: String(aweme.aweme_id), title, author, images: urls, video: '', cover: urls[0] }
  }
  const video = pickDouyinVideo(aweme.video)
  const cover =
    firstUrl(aweme.video?.origin_cover) ||
    firstUrl(aweme.video?.cover) ||
    firstUrl(aweme.video?.dynamic_cover) ||
    firstUrl(aweme.video?.ai_dynamic_cover)
  if (video) return { id: String(aweme.aweme_id), title, author, images: [], video, cover }
  return null
}

/* ------------------------------ 平台适配器 ------------------------------ */

const BILI_HEADERS = {
  referer: 'https://www.bilibili.com/',
  origin: 'https://www.bilibili.com',
  cookie: `buvid3=${Math.random().toString(16).slice(2)}infoc; b_nut=${Math.floor(Date.now() / 1000)}`,
}

async function resolveBilibili(idOrUrl, options) {
  const notes = []
  const id = /^BV/i.test(idOrUrl) || /^av\d+/i.test(idOrUrl) ? idOrUrl : extractId('bilibili', idOrUrl)
  if (!id) throw new Error('没有从链接里读出 BV 号')

  const query = /^BV/i.test(id) ? `bvid=${id}` : `aid=${id.replace(/^av/i, '')}`
  const view = await fetchJson(`https://api.bilibili.com/x/web-interface/view?${query}`, {
    headers: BILI_HEADERS,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  })
  if (view.json?.code !== 0) throw new Error(`B 站接口返回 ${view.json?.code}：${view.json?.message || '未知错误'}`)

  const data = view.json.data
  const cid = data.cid
  const pages = Array.isArray(data.pages) ? data.pages : []
  if (pages.length > 1) notes.push(`这是 ${pages.length} 分 P 的视频，这里只取第 1 P`)

  const play = await fetchJson(
    `https://api.bilibili.com/x/player/playurl?bvid=${data.bvid}&cid=${cid}&qn=64&fnval=0&fnver=0&fourk=0&platform=html5&high_quality=1`,
    { headers: BILI_HEADERS, timeoutMs: options.timeoutMs, signal: options.signal },
  )
  if (play.json?.code !== 0) throw new Error(`B 站取流失败 ${play.json?.code}：${play.json?.message || '需要登录的清晰度'}`)

  const durl = play.json.data?.durl || []
  const url = durl[0]?.url
  if (!url) throw new Error('B 站没有返回可直接下载的 mp4 地址')
  notes.push(`清晰度：${play.json.data?.accept_description?.[0] || '默认'}`)

  const cover = String(data.pic || '').replace(/^http:/, 'https:')
  return {
    platform: 'bilibili',
    id: data.bvid,
    title: String(data.title || '').trim(),
    author: String(data.owner?.name || '').trim(),
    engine: 'http',
    video: url,
    images: [],
    cover,
    audio: [],
    headers: { ...BILI_HEADERS },
    notes,
  }
}

async function resolveWeibo(idOrUrl, options) {
  const id = extractId('weibo', idOrUrl)
  if (!id) throw new Error('没有从链接里读出微博 id')
  const json = await fetchJson(`https://m.weibo.cn/statuses/show?id=${id}`, {
    headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' },
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  })
  const data = json.json?.data
  if (!data) throw new Error('微博接口没有返回内容（可能需要 cookie 或微博已删除）')

  const media = data.page_info?.media_info || {}
  const video = media.stream_url_hd || media.stream_url || ''
  const images = (Array.isArray(data.pics) ? data.pics : [])
    .map((p) => p?.large?.url || p?.url || '')
    .filter(Boolean)
  if (!video && !images.length) throw new Error('这条微博里没有视频或图片')

  const cover =
    data.page_info?.page_pic?.url ||
    data.page_info?.pic_info?.pic_big?.url ||
    data.page_info?.pic_info?.pic_mid?.url ||
    images[0] ||
    ''
  return {
    platform: 'weibo',
    id,
    title: String(data.text || '').replace(/<[^>]+>/g, ' ').trim().slice(0, 120),
    author: String(data.user?.screen_name || '').trim(),
    engine: 'http',
    video,
    images,
    cover,
    audio: [],
    headers: { referer: 'https://weibo.com/' },
    notes: [],
  }
}

/** 通用 HTTP：抓页面 HTML，找 og:video / og:image / 内嵌 JSON。 */
async function resolveGenericHttp(url, options, platform) {
  const page = await fetchText(url, { timeoutMs: options.timeoutMs, signal: options.signal })
  const found = mediaFromHtml(page.text)
  const ranked = rankMedia(found)
  const video = ranked.videos[0]?.url || ''
  const images = ranked.images.map((i) => i.url)
  if (!video && !images.length) throw new Error('页面里没有找到可下载的媒体地址')

  let title = ''
  const titleMatch = page.text.match(/<title[^>]*>([^<]{1,200})<\/title>/i)
  if (titleMatch) title = titleMatch[1].trim()

  return {
    platform,
    id: extractId(platform, page.url || url),
    title,
    author: '',
    engine: 'http',
    singleVideo: singleVideo(found, video),
    finalUrl: page.url || url,
    video,
    images,
    cover: images[0] || '',
    audio: ranked.audios.map((a) => a.url),
    headers: { referer: originOf(page.url || url) },
    notes: [],
  }
}

/* ------------------------------ 浏览器通道 ------------------------------ */

// Heuristic ranking alone (a background request, advert or recommendation)
// must never make a page eligible for the observation tool.
export function singleVideo(found, video) {
  return Boolean(video && found.some(c => c.url === video && ['dom-video','video','og:video'].includes(c.key)) &&
    !found.some(c => c.kind === 'audio' || c.kind === 'video-hls' || c.kind === 'video' && c.url !== video))
}

function viaBrowser(url, options, platform) {
  return capturePage({
    url,
    browserPath: options.browserPath,
    timeoutMs: options.browserTimeoutMs,
    settleMs: options.pageSettleMs,
    userAgent: options.userAgent,
    signal: options.signal,
  })
}

function collectFromCapture(page) {
  const candidates = []
  for (const body of page.json) {
    try {
      candidates.push(...mediaFromJson(JSON.parse(body.text)))
    } catch {
      /* 不是合法 JSON 就跳过 */
    }
  }
  for (const body of page.html) candidates.push(...mediaFromHtml(body.text))
  for (const url of page.resources) {
    if (isNoiseUrl(url)) continue
    if (/douyinvod|bytecdn|zjcdn|\.mp4|\.m3u8|media-video|xhscdn\/stream/i.test(url)) {
      candidates.push({ url, kind: 'video', key: 'resource', score: 1 })
    }
  }
  for (const url of page.videos) {
    if (!isNoiseUrl(url)) candidates.push({ url, kind: 'video', key: 'dom-video', score: 2 })
  }
  for (const url of page.images) {
    if (!isNoiseUrl(url)) candidates.push({ url, kind: 'image', key: 'dom-image', score: 1 })
  }
  return candidates
}

async function resolveViaBrowser(url, options, platform) {
  const page = await viaBrowser(url, options, platform)
  if (!page.ok) throw new Error(page.error || '浏览器解析失败')

  const notes = []
  const finalUrl = page.finalUrl || url
  const resolvedId = extractId(platform, finalUrl) || extractId(platform, url)

  let video = ''
  let images = []
  let title = page.title || ''
  let single = false
  let author = ''
  let cover = ''

  if (platform === 'douyin') {
    const detail = parseDouyinDetail(page.json, resolvedId)
    if (detail) {
      video = detail.video
      images = detail.images
      title = detail.title || title
      author = detail.author
      cover = detail.cover || ''
      notes.push('来源：作品详情接口')
    }
  }

  if (!video && !images.length) {
    const found = collectFromCapture(page)
    const ranked = rankMedia(found)
    const bestVideo = ranked.videos.find((v) => !/media-audio/i.test(v.url))
    video = bestVideo?.url || ''
    single = singleVideo(found, video)
    if (!video) {
      let imgs = ranked.images.map((i) => i.url)
      // 抖音页面上全是推荐位的封面图，只认作品图集（biz_tag=aweme_images）里的地址
      if (platform === 'douyin') imgs = imgs.filter((u) => /aweme[_-]images/i.test(u))
      images = imgs.slice(0, 60)
    }
  }

  // 视频作品不要夹带页面上的封面 / 推荐图
  if (platform === 'douyin' && video) images = []

  if (video && /\.m3u8/.test(video)) notes.push('该视频是 HLS 切片流，已保存播放列表地址而非单文件')
  if (!video && images.length) notes.push(`图文作品，共 ${images.length} 张`)
  if (!page.hit) notes.push('页面没有回吐明显的媒体接口数据，结果来自页面资源兜底，可能不完整')

  if (!video && !images.length) {
    throw new Error('浏览器里也没抓到媒体地址（作品可能已删除、需要登录，或仅粉丝可见）')
  }

  return {
    platform,
    id: resolvedId,
    title: String(title || '').replace(/\s*-\s*抖音$/, '').trim(),
    author,
    engine: 'browser',
    singleVideo: single,
    finalUrl,
    video,
    images,
    cover: cover || images[0] || '',
    audio: [],
    headers: { referer: originOf(finalUrl) },
    notes,
  }
}

/* ------------------------------ 入口 ------------------------------ */

/**
 * @param {string} input 分享文本或链接
 * @param {object} options 由 acquire.mjs 的 browserProbe 合并的抓取选项
 * @returns 解析结果（含 video / images / headers / notes）
 */
export async function resolveMedia(input, options = {}) {
  const sourceUrl = extractUrl(input)
  if (!sourceUrl) throw new Error('输入里没有找到 http(s) 链接')

  let platform = detectPlatform(sourceUrl)
  let id = extractId(platform, sourceUrl)
  let resolvedUrl = sourceUrl
  const notes = []

  if (!id && (platform === 'bilibili' || platform === 'weibo' || platform === 'kuaishou' || platform === 'xiaohongshu')) {
    try {
      const hop = await follow(sourceUrl, { timeoutMs: options.timeoutMs, signal: options.signal })
      if (hop.finalUrl && hop.finalUrl !== sourceUrl) {
        resolvedUrl = hop.finalUrl
        const nextPlatform = detectPlatform(resolvedUrl)
        if (nextPlatform !== 'generic') platform = nextPlatform
        id = extractId(platform, resolvedUrl)
      }
    } catch {
      /* 短链跟不动就按原链接继续试 */
    }
  }

  const runHttp = async () => {
    if (platform === 'bilibili') return resolveBilibili(id || resolvedUrl, options)
    if (platform === 'weibo') return resolveWeibo(id || resolvedUrl, options)
    return resolveGenericHttp(resolvedUrl, options, platform)
  }

  const runBrowser = async () => resolveViaBrowser(sourceUrl, options, platform)

  const preferBrowser = BROWSER_FIRST.has(platform)
  const attempts = preferBrowser ? [runBrowser, runHttp] : [runHttp, runBrowser]

  let lastError = null
  let result = null
  for (const attempt of attempts) {
    try {
      result = await attempt()
      if (result && (result.video || (result.images && result.images.length))) break
      result = null
    } catch (err) {
      lastError = err
    }
  }

  if (!result) {
    const hint = lastError ? String(lastError.message || lastError) : '没有解析出媒体地址'
    const error = new Error(hint)
    error.notes = notes
    throw error
  }

  return {
    ...result,
    notes: [...notes, ...(result.notes || [])].filter(Boolean),
    sourceUrl,
    finalUrl: result.finalUrl || resolvedUrl,
    platformLabel: PLATFORM_LABEL[result.platform] || result.platform,
    cover: result.cover || '',
    headers: result.headers || {},
  }
}

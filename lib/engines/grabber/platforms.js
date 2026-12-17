/** 平台识别与作品 id 提取。 */
import { hostOf } from './http.js'

const RULES = [
  ['douyin', /(^|\.)(douyin\.com|iesdouyin\.com|amemv\.com)$/],
  ['xiaohongshu', /(^|\.)(xiaohongshu\.com|xhslink\.com)$/],
  ['bilibili', /(^|\.)(bilibili\.com|b23\.tv|bili2233\.cn|biliimg\.com)$/],
  ['tiktok', /(^|\.)(tiktok\.com|vt\.tiktok\.com|tiktokv\.com)$/],
  ['kuaishou', /(^|\.)(kuaishou\.com|gifshow\.com|chenzhongtech\.com|kuaishouapp\.com)$/],
  ['weibo', /(^|\.)(weibo\.com|weibo\.cn|t\.cn)$/],
  ['youtube', /(^|\.)(youtube\.com|youtu\.be)$/],
  ['instagram', /(^|\.)(instagram\.com|instagr\.am)$/],
]

export function detectPlatform(url) {
  const host = hostOf(url)
  if (!host) return 'generic'
  for (const [name, re] of RULES) if (re.test(host)) return name
  return 'generic'
}

const ID_PATTERNS = {
  douyin: [
    /(?:video|note|slides)\/(\d{15,25})/,
    /[?&]modal_id=(\d{15,25})/,
    /[?&]aweme_id=(\d{15,25})/,
  ],
  xiaohongshu: [
    /(?:explore|discovery\/item|item)\/([0-9a-f]{20,32})/i,
    /[?&]noteId=([0-9a-f]{20,32})/i,
  ],
  bilibili: [/(BV[0-9A-Za-z]{10})/, /\/av(\d+)/i],
  tiktok: [/\/video\/(\d{15,25})/, /[?&]item_id=(\d{15,25})/],
  kuaishou: [/short-video\/([\w-]{6,40})/, /[?&]photoId=([\w-]{6,40})/, /\/fw\/photo\/([\w-]{6,40})/],
  weibo: [/\/detail\/([\w]{6,20})/, /\/status\/([\w]{6,20})/, /\/tv\/show\/([\w]{6,20})/, /\/([A-Za-z0-9]{9,12})(?:$|\?)/],
  youtube: [/(?:v=|youtu\.be\/)([A-Za-z0-9_-]{11})/],
}

export function extractId(platform, url) {
  const list = ID_PATTERNS[platform]
  if (!list) return ''
  for (const re of list) {
    const m = String(url || '').match(re)
    if (m) return m[1]
  }
  return ''
}

/** 这些平台的页面靠签名接口喂数据，纯 HTTP 拿不到，直接走浏览器更省事。 */
export const BROWSER_FIRST = new Set(['douyin', 'xiaohongshu', 'tiktok', 'kuaishou'])

export const PLATFORM_LABEL = {
  douyin: '抖音',
  xiaohongshu: '小红书',
  bilibili: '哔哩哔哩',
  tiktok: 'TikTok',
  kuaishou: '快手',
  weibo: '微博',
  youtube: 'YouTube',
  instagram: 'Instagram',
  generic: '网页',
}
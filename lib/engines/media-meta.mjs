/**
 * 轻量媒体元数据补充（仅调用本机已有 ffprobe，读流头，不下载整段）。
 * 主要给分享页只提供分辨率/码率、但没有 fps 字段的平台（抖音、小红书）补帧率。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

export function parseFrameRate(rate) {
  const s = String(rate || '').trim()
  if (!s) return 0
  const m = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(s)
  let n = 0
  if (m) {
    const num = Number(m[1]); const den = Number(m[2])
    if (!(num > 0) || !(den > 0)) return 0
    n = num / den
  } else {
    n = Number(s)
  }
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(n * 100) / 100
}

export async function probeStreamMeta(ffprobe, url, headers = null) {
  if (!ffprobe || !url) return null
  const args = [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name,avg_frame_rate,r_frame_rate,pix_fmt',
    '-of', 'json',
  ]
  if (headers && typeof headers === 'object') {
    const block = Object.entries(headers)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}: ${v}\r\n`).join('')
    if (block) args.push('-headers', block)
  }
  args.push(url)
  try {
    const { stdout } = await execFileP(ffprobe, args, {
      timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8',
    })
    const j = JSON.parse(String(stdout || '{}'))
    const s = Array.isArray(j.streams) ? j.streams[0] : null
    if (!s) return null
    const fps = parseFrameRate(s.avg_frame_rate) || parseFrameRate(s.r_frame_rate)
    const codecRaw = String(s.codec_name || '').toLowerCase()
    const codec = codecRaw === 'h264' ? 'H.264' : codecRaw === 'hevc' ? 'H.265'
      : codecRaw === 'av1' ? 'AV1' : codecRaw === 'vp9' ? 'VP9' : codecRaw === 'vp8' ? 'VP8' : ''
    return { width: Number(s.width) || 0, height: Number(s.height) || 0, fps, codec }
  } catch {
    return null
  }
}

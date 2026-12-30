/**
 * 轻量媒体元数据补充（仅调用本机已有 ffprobe，读流头，不下载整段）。
 * 主要给分享页只提供分辨率/码率、但没有 fps 字段的平台（抖音、小红书）补帧率。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

// A displayed short edge and a rounded fps are not rendition identifiers.
// Carry only ffprobe scalars across normalization. The executable never
// comes from a media field and must not be serialized into the public plan.
const measured = Symbol('private measured track')
const visual = ['width','height','codec_name','pix_fmt','avg_frame_rate','r_frame_rate','color_transfer','color_primaries']
const audio = ['codec_name','sample_rate','channels','channel_layout']
export const streamEntries = 'stream=codec_type,' + [...new Set([...visual,...audio])].join(',')
const project = (s, fields) => fields.map(k=>s?.[k] ?? null)
export function captureMeasurement(ffprobe, v, a, floor) {
  const video = Object.freeze(project(v,visual))
  // undefined: not measured; null: measured, no embedded audio.
  const embedded = a == null ? a : Object.freeze(project(a,audio))
  return { [measured]: Object.freeze({ ffprobe,video,embedded, ...(floor && { floor:Object.freeze({ ...floor }) }) }) }
}
export function forwardMeasurement(v) { return v?.[measured] ? { [measured]: v[measured] } : {} }
export function measuredStamp(v) {
  const row=v?.[measured]
  return row ? [row.video,row.embedded !== undefined,row.embedded,...(row.floor ? [row.floor] : [])] : null
}

// Compare again before the staging file is committed. No manifests, remote
// protocols or external data references. Do not retry a different rendition.
export async function checkMeasurement(v, file, signal, externalAudio=false) {
  const facts=v?.[measured]
  if (!facts) return
  signal.throwIfAborted()
  try {
    const args=['-v','error','-protocol_whitelist','file','-format_whitelist','mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,flv,mpegts,avi,mpeg,ogg',
      '-enable_drefs','0','-use_absolute_path','0','-show_entries',streamEntries,'-of','json','-i',file]
    const { stdout }=await execFileP(facts.ffprobe,args,{timeout:20000,signal,windowsHide:true,maxBuffer:1024*1024,encoding:'utf8'})
    const {streams}=JSON.parse(stdout)
    const picture=streams.find(s=>s.codec_type==='video'), sound=streams.find(s=>s.codec_type==='audio')
    const equal=(s,keys,expected)=>s && keys.every((key,i)=>expected[i]===null || expected[i]===s[key])
    const floor = facts.floor
    const meetsFloor = !floor || (picture && Math.min(picture.width,picture.height) >= (floor.minEdge || 1) &&
      Math.max(picture.width,picture.height) >= (floor.minLongEdge || 1))
    if (meetsFloor && equal(picture,visual,facts.video) && (externalAudio ? !!sound : facts.embedded === undefined ||
        (facts.embedded === null ? !sound : equal(sound,audio,facts.embedded)))) return
  } catch { signal.throwIfAborted() }
  throw Object.assign(new Error('实测视频或音轨与预览不符或无法复核，请重新解析'),{code:'SOURCE_MISMATCH'})
}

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
    '-show_entries', streamEntries,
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
    return { width: Number(s.width) || 0, height: Number(s.height) || 0, fps, codec:codec || codecRaw,
      ...captureMeasurement(ffprobe,s) }
  } catch {
    return null
  }
}

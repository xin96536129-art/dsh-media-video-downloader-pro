import { randomUUID } from 'node:crypto'
import { audioAvailable, needsMux } from './download-plan.mjs'
import { previewFacts } from './engines/quality.mjs'
import { measuredStamp } from './engines/media-meta.mjs'
import { candidates, details, digest } from './sources/manifest.mjs'
import { cancelJob, getJob, publicJob } from './jobs.mjs'
import { fmtTime } from './media.mjs'

export function safeText(value, limit = 500) {
  return String(value ?? '').replace(/(?:cookie|authorization)\s*:[^\r\n]*/gi, '[已隐藏]')
    .replace(/(?:https?|socks[45]h?):\/\/[^\s]+/gi, '[URL]').replace(/[\x00-\x1f]/g, ' ').slice(0, limit)
}

// Only plain display fields cross the model boundary. No raw extractor objects or signed URLs.
export function describeProbe(p) {
  const title = safeText(p.title)
  const qualities = p.qualities.map(q => ({
    id: safeText(q.id, 200), qn: q.qn, group: safeText(q.group), groupLabel: safeText(q.groupLabel),
    label: safeText(q.label), height: q.height, width: q.width, pixelHeight:q.pixelHeight, fps: q.fps, codec: safeText(q.codec),
    size: q.size, merge: needsMux(p.source, q, p.audios), ext: safeText(q.ext),
  }))
  const audios = (p.audios || []).map(a => ({ id: safeText(a.id), label: safeText(a.label), kbps: a.kbps }))
  const assets = { videos: qualities, audios, images: p.images?.length || 0, covers: p.covers?.length || 0, avatar: Boolean(p.avatar) }
  const label = q => [q.label, q.width && q.pixelHeight && `${q.width}×${q.pixelHeight}`, q.fps && `${q.fps}fps`, q.codec].filter(Boolean).join(' · ')
  const lines = [
    `标题：${title}　作者：${safeText(p.uploader) || '未知'}`,
    `平台：${p.platform}　来源：${p.source}　时长：${p.duration ? fmtTime(p.duration) : '未知'}　独立字幕轨：${p.hasSubtitles ? '已发现' : '未确认（不代表没有画面文字或声音）'}`,
    ...qualities.slice(0, 24).map(q => `variantId=${q.id}　${label(q)}${q.merge ? ' · 需合流' : ''}`),
    ...(qualities.length > 24 ? [`另有 ${qualities.length - 24} 条，完整选项见 qualityJson。`] : []),
    ...audios.slice(0, 8).map(a => `audioId=${a.id}　${a.label}`),
    assets.images && `图文图片：${assets.images} 张`, assets.covers && `封面：${assets.covers} 张`,
    p.hasAudio && !qualities.length && '纯音频源：可用 mode="audio" 保存 MP3。',
  ]
  return {
    ok: true, title, source: p.source, duration: String(p.duration), message: lines.filter(Boolean).join('\n'),
    qualities: qualities.map(label).join(', '), qualityJson: JSON.stringify(qualities),
    infoJson: JSON.stringify({ source: p.source, title, duration: p.duration, assets }),
  }
}

// A native ID is local to a single preview, never a standing instruction to
// download whichever row happens to have that ID on the next network call.
// Keep only digests and a revision, not media addresses, session objects or
// raw extractor records. Observation capabilities are entirely separate.
function previewStamp(p) {
  const info = p.info ?? p, { platform, workId, videos, audios, part } = candidates(info)
  const fields = ['id','qn','group','label','width','height','pixelHeight','fps','codec','codecId','size','bandwidth','kbps',
    'ext','merge','silent','vip','hdr','depth','language','role','audioId','sampling','channels','codecProfile','exactRate']
  const list = rows => rows.map(item => [...fields.map(k => item[k]),measuredStamp(item)])
  const raw = details(info)
  const version = platform === 'douyin' ? [raw?.video?.vid,raw?.create_time,raw?.update_time] :
    platform === 'xhs' ? [raw?.time,raw?.lastUpdateTime,raw?.video?.media?.videoId] : null
  // Display adapters simplify codec, frame rate and audio details. Include
  // their source facts as well. Allow a CDN host/signature refresh, not a
  // different asset path or video ID. Only the resulting digest is retained.
  function native(rows) {
    return rows?.map(item => {
      const u = URL.canParse(item.url) ? new URL(item.url) : null
      return [fields.map(k=>item[k]), u?.pathname, u?.searchParams.get('video_id'), u?.searchParams.get('ratio')]
    })
  }
  return digest([platform, platform === 'stream' ? null : workId, part, info.cid, info.version, info.duration, info.hasAudio,
    version, ['bilibili','xhs','douyin'].includes(platform) ? [native(info.videos), native(info.audios)] : null,
    list(videos), list(audios), p.qualities === videos ? null : list(p.qualities), p.audios && p.audios !== audios ? list(p.audios) : null,
    platform === 'ytdlp' ? previewFacts(details(info)) : null,
    platform === 'browser' ? videos.map(v => v.url) : null])
}

export function exactPreviews(lifetime) {
  const rows = new Map()
  lifetime.addEventListener('abort', () => rows.clear(), { once:true })
  function expired() { throw badRequest('精确选项已变化、过期或不属于本次解析，请重新解析后选择') }
  function prune() {
    for (const [key, row] of rows) if (row.access.aborted || row.until <= Date.now()) rows.delete(key)
  }
  function issue(p, scope, access) {
    prune()
    const ref = randomUUID(), video = p.source === 'stream' ? 'stream' : 'v'
    const tag = (items, kind) => items?.map((item,i) => ({ ...item, id:`${kind}:${ref}:${i}` }))
    const shown = describeProbe({ ...p, qualities:tag(p.qualities,video), audios:tag(p.audios,'a') })
    if (p.qualities.length || p.audios?.length) {
      if (rows.size >= 64) rows.delete(rows.keys().next().value)
      rows.set(ref, { scope, access, video, stamp:previewStamp(p), until:Date.now()+600000 })
      shown.message += '\n精确 ID 仅限本会话、本次解析和同一输入，最多 10 分钟。失效须重新选择。'
    }
    return shown
  }
  function order(args, scope, access) {
    const fields = ['variantId','audioId'].filter(k => args[k] != null && args[k] !== '')
    if (!fields.length) return
    prune()
    let row
    const picks = fields.map(k => {
      const m = typeof args[k] === 'string' && /^(v|a|stream):([a-f0-9-]{36}):(0|[1-9]\d{0,6})$/.exec(args[k])
      const match = m && rows.get(m[2])
      if (!match || (row && row !== match) || match.scope !== scope || match.access !== access ||
          m[1] !== (k === 'audioId' ? 'a' : match.video)) expired()
      row = match
      return [k, Number(m[3]), m[2]]
    })
    return p => {
      if (rows.get(picks[0][2]) !== row || row.until <= Date.now() || access.aborted || previewStamp(p) !== row.stamp) expired()
      const selected = { ...args }
      for (const [k,i] of picks) {
        const list = k === 'audioId' ? p.audios : p.qualities, id = list?.[i]?.id
        if (id == null || !String(id) || list.filter(v => String(v.id) === String(id)).length !== 1) expired()
        selected[k] = id
      }
      return selected
    }
  }
  return { issue, order }
}

// The preview and the download validator consume the same normalized assets. Only the
// source video is estimated; the size of audio, artwork and final packaging is unknown.
function displayVariant(v, info) {
  const bytes = Number(v.size) || Math.round(Number(v.bandwidth) * Number(info.duration) / 8)
  const split = needsMux(info.source, v, info.assets.audios)
  return {
    id: v.id, qn: v.qn, group: v.group, groupLabel: safeText(v.groupLabel), label: safeText(v.label),
    width: v.width, height: v.height, pixelHeight:v.pixelHeight, fps: v.fps, codec: safeText(v.codec), vip: Boolean(v.vip),
    size: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0,
    merge: split, silent: Boolean(v.silent || (info.source === 'bilibili' && !split)),
    ext: safeText(v.ext, 12),
  }
}

/** The panel passes a short-lived reference, not a second, editable copy of the download plan. */
export function probeCache() {
  const cache = new Map()
  function prune() {
    for (const [key, entry] of cache) if (cache.size > 50 || entry.expires <= Date.now()) cache.delete(key)
  }
  return {
    put(url, info) {
      const ref = randomUUID(), photos = []
      const handles = new Map()
      const image = url => {
        if (!url) return ''
        if (!handles.has(url)) handles.set(url, `${ref}:${photos.push(url) - 1}`)
        return handles.get(url)
      }
      const photo = ({ id, label, url }) => ({ id, label: safeText(label), url: image(url) })
      const a = info.assets
      const assets = {
        author: safeText(a.author), cover: image(a.cover), avatar: image(a.avatar), images: a.images.map(photo), covers: a.covers.map(photo),
        videos: a.videos.map(v => displayVariant(v, info)),
        audios: a.audios.map(({ id, label, kbps, vip }) => ({ id, label: safeText(label), kbps, vip })),
      }
      cache.set(ref, { info, url, photos, expires: Date.now() + 10 * 60000 })
      prune()
      return { ref, source: info.source, title: safeText(info.title), duration: info.duration,
        hasAudio: info.hasAudio, canExtractAudio: audioAvailable(info), assets }
    },
    get(url, ref) {
      prune()
      const entry = cache.get(ref)
      return entry?.url === url ? entry.info : null
    },
    photo(value) {
      prune()
      const [ref, index] = value.split(':')
      return /^\d+$/.test(index) && cache.get(ref)?.photos[index]
    },
    clear: () => cache.clear(),
  }
}

export function sessionJobs() {
  const owners = new WeakMap()
  return {
    started(key, job) {
      owners.set(getJob(job.id), key)
      return { ok: true, jobId: job.id, status: 'running', message: `已启动下载，尚未确认保存。jobId=${job.id}；用 status 查询结果。` }
    },
    inspect(key, id, cancel) {
      const handle = getJob(id)
      if (!handle || owners.get(handle) !== key) return { ok: false, message: '当前会话没有该任务，或记录已过期。' }
      if (cancel && handle.status === 'running') cancelJob(id)
      const { status, items, partial, error } = publicJob(handle)
      const done = items.filter(i => i.status === 'done')
      const bytes = items.flatMap(i => i.parts).reduce((n, p) => n + (p.received || 0), 0)
      const state = { running: handle.controller.signal.aborted ? '已请求取消，等待清理' : '下载中',
        canceled: '已取消', error: '下载失败', done: partial ? '部分成功' : '已保存' }[status]
      // A late failed image must not disappear behind twenty successful paths.
      const failures = new Map()
      items.forEach((item, index) => {
        if (!item.error) return
        if (!failures.has(item.error)) failures.set(item.error, [])
        failures.get(item.error).push(index + 1)
      })
      const reasons = [...failures].map(([reason, positions]) => `任务项 ${positions.join('、')}：${reason}`)
      const lines = [state, `已保存 ${done.length} 项${bytes ? '，已接收 ' + bytes + ' 字节' : ''}`, !failures.has(error) && error,
        ...reasons.slice(0, 20), reasons.length > 20 && `另有 ${reasons.length - 20} 类失败，请查看下载队列。`,
        ...items.flatMap(i => [i.file, i.note]).filter(Boolean).slice(0, Math.max(0, 20 - reasons.length))]
      return { ok: true, jobId: id, status, partial, message: lines.filter(Boolean).join('\n'),
        ...(done[0]?.file ? { filePath: done[0].file } : {}) }
    },
  }
}

export function badRequest(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode })
}

export async function readJsonBody(req) {
  const limit = 1024 * 1024
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buf.length
    if (length > limit) throw badRequest('请求体超过 1 MiB', 413)
    chunks.push(buf)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
    if (body && typeof body === 'object' && !Array.isArray(body)) return body
  } catch { /* report the same error for invalid input shapes */ }
  throw badRequest('请求体必须是合法的 JSON 对象')
}

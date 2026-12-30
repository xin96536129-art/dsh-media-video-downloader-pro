import { mkdtemp, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { startJob } from './jobs.mjs'
import { parseNetscapeCookies, cookieMatchesUrl } from './engines/cookies.mjs'
import { checkMeasurement } from './engines/media-meta.mjs'
import { publishFile } from './engines/publish.mjs'

export function fmtTime(sec) {
  const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000))
  const secs = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
  const frac = ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0').replace(/0+$/, '') : ''
  return `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${secs}${frac}`
}

/** All timestamps are absolute. An explicit step takes precedence over automatic density. */
export function planFrames(duration, cfg, { startSec = 0, endSec, maxFrames = cfg.maxFrames, intervalSec } = {}) {
  if (!Number.isFinite(startSec) || startSec < 0 || startSec > 1e9) throw new Error('startSec 必须是非负秒数')
  if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > cfg.maxFrames) throw new Error(`maxFrames 需为 1~${cfg.maxFrames} 的整数`)
  if (intervalSec !== undefined && (!Number.isFinite(intervalSec) || intervalSec < 0.001)) throw new Error('intervalSec 至少为 0.001 秒')
  if (endSec !== undefined && (!Number.isFinite(endSec) || endSec > 1e9)) throw new Error('endSec 无效')
  const known = Number.isFinite(duration) && duration > 0
  if (!known && endSec === undefined) return { interval: 0, times: [startSec] }
  const end = known ? Math.min(duration, endSec ?? duration) : endSec
  const span = end - startSec
  if (span < 0.000999999) throw new Error('抽帧时间范围无效：请检查起止秒数与媒体时长')
  const requested = intervalSec ? Math.ceil(span / intervalSec) : Math.max(cfg.minFrames, Math.min(50, Math.ceil(span / 2)))
  const count = Math.min(requested, maxFrames, Math.floor(span * 1000 + 1e-6))
  const step = intervalSec && requested <= count ? intervalSec : span / count
  const times = Array.from({ length: count }, (_, i) => {
    const start = startSec + step * i
    const midpoint = start + Math.min(step, end - start) / 2
    return Math.min(Math.ceil(end * 1000) - 1, Math.round(midpoint * 1000)) / 1000
  })
  return { interval: count === 1 ? 0 : Number(step.toFixed(3)), times: [...new Set(times)] }
}

export function webUrl(value, field = '链接') {
  try {
    if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value) || !/^https?:\/\//i.test(value)) throw new Error()
    const parsed = new URL(value)
    if (parsed.username || parsed.password || !parsed.hostname) throw new Error()
    return parsed
  } catch { throw new Error(`${field}需要有效的 http(s) 链接，不可包含认证信息或控制符`) }
}

// -cookies is an internal option consumed by withPrivateInputs before spawn.
export async function mediaInput(value, referer, cfg, ua = '') {
  const input = webUrl(value, '媒体')
  const args = ['-protocol_whitelist', 'http,https,tcp,tls,crypto', '-rw_timeout', '30000000']
  const ref = referer ? webUrl(referer, 'Referer').href : ''
  const agent = ua.replace(/^user-agent:\s*/i, '') || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
  if ((cfg.cookiesFile || cfg.cookieText) && input.protocol === 'https:') {
    const jar = cfg.cookiesFile ? await readFile(cfg.cookiesFile, 'utf8').catch(() => '') : cfg.cookieText
    const cookies = parseNetscapeCookies(jar).filter(c => cookieMatchesUrl(c, input))
    if (cookies.length) return [...args, '-cookies', { url: value, cookies, ref, ua: agent }]
  }
  if (ref) args.push('-referer', ref)
  args.push('-user_agent', agent)
  return args
}

// Direct and proxy seeks share a work lease. A fallback may reuse completed
// frames, but must never pick up an interrupted FFmpeg output as a valid frame.
export async function seekFrames({ ff, run, signal, source, input = [], mode, times, outDir, quality }) {
  const done = [], failed = []
  const direct = mode === 'seek'
  const hasData = async file => (await stat(file).catch(() => null))?.size > 0
  for (const t of times) {
    if (signal?.aborted) break
    const out = join(outDir, `f${String(t).padStart(5, '0')}.jpg`)
    if (await hasData(out)) { done.push(t); continue }
    const temp = out + '.part.jpg'
    try {
      const result = await run(ff, [
        '-y', '-nostdin', '-hide_banner', '-loglevel', 'error', ...input,
        '-ss', String(t), '-i', source, '-frames:v', '1', '-q:v', String(quality), temp,
      ], direct ? 90000 : 60000, null, signal)
      if (result.code !== 0 || signal?.aborted || !await hasData(temp)) { failed.push(t); continue }
      await rename(temp, out)
      done.push(t)
    } finally { await rm(temp, { force: true, maxRetries: 3 }) }
  }
  const reason = direct ? '直链抽帧全部失败' : '本地抽帧全部失败'
  return { ok: done.length > 0, times: done, failed, mode, reason: signal?.aborted ? '已取消' : done.length ? '' : reason }
}

export function startDirect({ plan, run, cfg, referer, afterTransfer }) {
  const { ffmpeg: ff, title, video, audio } = plan
  const streamUrl = video.url, audioUrl = audio?.url
  return startJob(title, cfg.downloadDir, null, async ({ job, signal, addItem }) => {
    const item = addItem('video', audioUrl ? '直链视频 + 独立音轨' : '直链视频')
    const file = join(job.dir, `stream-${job.id}.mp4`)
    // The public job ID is not proof of ownership of a pre-existing .part.
    const stage = await mkdtemp(join(job.dir, '.stream-'))
    const temp = join(stage, 'output.part')
    try {
      // Stream-copy can otherwise exit 0 after a demux error and leave a playable prefix.
      const inputs = ['-n', '-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror']
      for (const url of [streamUrl, audioUrl].filter(Boolean)) inputs.push(...await mediaInput(url, referer, cfg), '-i', url)
      signal.throwIfAborted()
      const result = await run(ff, [...inputs, '-map', '0:v:0', '-map', audioUrl ? '1:a:0' : '0:a:0?',
        '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', temp], 1800000, null, signal)
      signal.throwIfAborted()
      if (result.code !== 0 || !(await stat(temp).catch(() => null))?.size) throw new Error('直链下载或合流失败，请检查链接有效期、编码和音轨')
      await checkMeasurement(video,temp,signal,Boolean(audioUrl))
      signal.throwIfAborted()
      item.file = await publishFile(temp, file, signal)
      item.status = 'done'
    } finally {
      await rm(temp, { force: true, maxRetries: 3 }).catch(() => {})
      await rmdir(stage).catch(() => {}) // never recurse into unrelated files
    }
  }, afterTransfer)
}

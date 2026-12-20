import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { contained } from './storage.mjs'
import { fmtTime, planFrames, webUrl, mediaInput, seekFrames } from './media.mjs'
import { describeProbe, sessionJobs, safeText } from './protocol.mjs'
import { buildSheets } from './sheets.mjs'
import { cancelJob } from './jobs.mjs'
import { fetchArtwork, imageExtFrom } from './engines/native-transfer.mjs'
import { defaultReferer, nativeHeaders, probeByStream } from './probe.mjs'
import { evidence, loadConfig, run, cleanError, resolveYtdlp, ytdlpInvocation, ytdlpBaseArgs, findFfmpeg, findFfprobe } from './runtime.mjs'

function textBlock(text) {
  return [{ type: 'text', text }]
}

async function grabFromDirect(streamUrl, times, outDir, cfg, referer, extraHeaders, signal = null) {
  const ff = await findFfmpeg()
  if (!ff) return { ok: false, times: [], reason: '找不到 ffmpeg' }
  await mkdir(outDir, { recursive: true })
  const input = await mediaInput(streamUrl, referer, cfg, extraHeaders)
  return seekFrames({ ff, run, signal, source: streamUrl, input, mode: 'seek', times, outDir, quality: cfg.jpegQuality })
}

/** 下载低清代理片，再从本地抽帧。理解不需要高画质，这个又快又稳。 */
async function grabByProxy(url, times, outDir, cfg, duration, signal = null) {
  if (signal?.aborted) return { ok: false, times: [], reason: '已取消' }
  const resolved = await resolveYtdlp()
  if (resolved.kind === 'none') return { ok: false, times: [], reason: '找不到 yt-dlp' }
  const ff = await findFfmpeg()
  if (!ff) return { ok: false, times: [], reason: '找不到 ffmpeg' }
  await mkdir(outDir, { recursive: true })

  const proxyPath = join(outDir, 'proxy.mp4')
  if (!existsSync(proxyPath)) {
    // 长视频压到 360p，短视频 480p，兼顾体积与可读性
    const maxH = (Number(duration) || 0) > 1800 ? 360 : 480
    const base = await ytdlpBaseArgs()
    const { cmd, args, env } = ytdlpInvocation(resolved, [
      ...base, '--no-playlist',
      '-f', `bv*[height<=${maxH}]/b[height<=${maxH}]/b`,
      '--merge-output-format', 'mp4',
      '-o', proxyPath, '--', url,
    ])
    const r = await run(cmd, args, 1800000, env, signal)
    if (signal?.aborted) {
      try { await rm(proxyPath, { force: true }); await rm(proxyPath + '.part', { force: true }) } catch { /* ignore */ }
      return { ok: false, times: [], reason: '已取消' }
    }
    if (r.code !== 0 || !existsSync(proxyPath)) {
      // yt-dlp 失败可能留下 .part / 半截文件；删掉，避免下次 existsSync 把坏文件当成品
      try { await rm(proxyPath, { force: true }); await rm(proxyPath + '.part', { force: true }) } catch { /* ignore */ }
      return { ok: false, times: [], reason: `代理片下载失败：${cleanError(r.stderr)}` }
    }
  }

  return seekFrames({ ff, run, signal, source: proxyPath, mode: 'proxy', times, outDir, quality: cfg.jpegQuality })
}

async function grabBySegments(url, times, outDir, cfg, signal = null) {
  if (signal?.aborted) return { ok: false, times: [], reason: '已取消' }
  const resolved = await resolveYtdlp()
  if (resolved.kind === 'none') return { ok: false, times: [], reason: '找不到 yt-dlp' }
  const ff = await findFfmpeg()
  if (!ff) return { ok: false, times: [], reason: '找不到 ffmpeg' }
  const base = await ytdlpBaseArgs()
  await mkdir(outDir, { recursive: true })
  const done = []
  for (const t of times) {
    if (signal?.aborted) break
    const segDir = join(outDir, `seg${t}`)
    await mkdir(segDir, { recursive: true })
    const { cmd, args, env } = ytdlpInvocation(resolved, [
      ...base, '--no-playlist',
      '--download-sections', `*${t}-${t + 2}`,
      '-f', 'bv*[height<=1080]/b',
      '-o', join(segDir, 'seg.%(ext)s'), '--', url,
    ])
    const r = await run(cmd, args, 120000, env, signal)
    if (r.code !== 0) continue
    const files = await readdir(segDir).catch(() => [])
    const vf = files.find((f) => /\.(mp4|mkv|webm|flv)$/i.test(f))
    if (!vf) continue
    const out = join(outDir, `f${String(t).padStart(5, '0')}.jpg`)
    const r2 = await run(ff, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', join(segDir, vf), '-frames:v', '1', '-q:v', String(cfg.jpegQuality), out,
    ], 60000, null, signal)
    if (r2.code === 0 && existsSync(out)) done.push(t)
  }
  return { ok: done.length > 0, times: done, reason: signal?.aborted ? '已取消' : (done.length ? '' : '分段抽帧全部失败') }
}

async function composeSheets(frames, dir, cfg, signal) {
  return buildSheets(frames, dir, cfg, { ff: await findFfmpeg(), ffprobe: await findFfprobe(), run, signal, fmtTime })
}

const TOOL_DESCRIPTION = `视频下载器pro：解析、理解或保存 B站、抖音、小红书等站点的视频和图集。probe 列出可选 variantId、audioId；understand 返回本地宫格路径和时间轴，用 read_image 查看，zoom 放大单格。无需为下载先做理解。
只在用户明确要求保存时 download；返回 jobId 表示已启动，不是已保存。用 status 确认文件或部分失败，cancel 请求取消。list、cleanup 仅管理本会话的理解记录，不删除下载成品。`

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['probe', 'understand', 'zoom', 'download', 'status', 'cancel', 'list', 'cleanup'],
      description: 'probe 解析 | understand 抽帧 | zoom 放大 | download 保存 | status 查询 | cancel 取消 | list 列表 | cleanup 清理',
    },
    url: { type: 'string', description: '视频链接（http 或 https）' },
    streamUrl: { type: 'string', description: '视频直链（yt-dlp 解析不了时用浏览器获取后传入）' },
    audioUrl: { type: 'string', description: '音频直链（DASH 双流，下载合并时用）' },
    referer: { type: 'string', description: '直链访问所需 Referer，默认按站点推断' },
    jobId: { type: 'string', description: '本会话 download 返回的任务 ID，status / cancel 必填' },
    videoId: { type: 'string', description: 'zoom 使用的理解记录 ID；cleanup 时传入表示保留这条记录' },
    startSec: { type: 'number', minimum: 0, description: '理解区间起点（秒），默认 0' },
    endSec: { type: 'number', exclusiveMinimum: 0, description: '理解区间终点（秒），默认片尾' },
    maxFrames: { type: 'integer', minimum: 1, maximum: 500, description: '本次抽帧预算，不超过设置中的最大帧数' },
    intervalSec: { type: 'number', minimum: 0.001, description: '抽帧间隔（秒）。不填按时长自动计算' },
    canvas: { type: 'integer', minimum: 256, maximum: 4096, description: '宫格画布边长，默认 1536' },
    sheetIndex: { type: 'integer', minimum: 1, description: 'zoom 时第几张宫格（从 1 开始）' },
    cellIndex: { type: 'integer', minimum: 1, description: 'zoom 时第几格（从 1 开始）' },
    preset: { type: 'string', enum: ['highest', 'fhd', 'hd', 'sd'], description: 'download 画质上限：highest 最高 | fhd 1080P | hd 720P | sd 480P' },
    variantId: { type: 'string', description: 'download 可选：probe 返回的 qualityJson[].id / assets.videos[].id；按精确流下载（含 fps/编码），优先于 preset' },
    mode: { type: 'string', enum: ['video', 'audio'], description: 'download：video 下载视频（默认）| audio 仅下载音频 MP3（仅 B站 / yt-dlp）' },
    cover: { type: 'boolean', description: 'download 时是否同时保存封面' },
    audioId: { type: 'string', description: 'B站音轨 id（probe 的 assets.audios[].id）；不填用最高音质' },
  },
  required: ['action'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    message: { type: 'string' },
    videoId: { type: 'string' },
    title: { type: 'string' },
    duration: { type: 'string' },
    qualities: { type: 'string' },
    qualityJson: { type: 'string' },
    sheetPaths: { type: 'string' },
    timeline: { type: 'string' },
    imagePath: { type: 'string' },
    filePath: { type: 'string' },
    jobId: { type: 'string' }, status: { type: 'string' }, partial: { type: 'boolean' },
    infoJson: { type: 'string' },
    source: { type: 'string' },
  },
  required: ['ok', 'message'],
}

/** 会话身份：DSH 0.3+ 在 ToolRunContext.agent.session.id；旧版/测试台退回 ctx.get('session') / default。 */
function sessionKeyFromExec(exec, ctx) {
  const a = exec?.agent
  const id = a?.session?.id || a?.sessionId || a?.session?.sessionId
    || exec?.session?.id || exec?.sessionId
  if (id) return String(id)
  try {
    const s = ctx?.get?.('session')
    const legacy = s?.id || s?.sessionId || s?.session?.id
    if (legacy) return String(legacy)
  } catch { /* ignore */ }
  return 'default'
}

export function createTool(ctx, { probe, download, revision, lifetime }) {
  const session = sessionJobs()
  return {
    name: 'video_lens',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => textBlock(String(value?.message ?? '')),
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `视频下载器pro · ${({
        probe: '解析', understand: '理解', zoom: '放大', download: '下载', status: '进度', cancel: '取消', list: '列表', cleanup: '清理',
      })[args?.action] || '操作'}`,
      kind: 'other',
    }),
    execute: async (args, exec) => {
      const action = String(args?.action || 'probe')
      const sessionKey = sessionKeyFromExec(exec, ctx)
      const caller = exec?.signal ? AbortSignal.any([exec.signal, lifetime]) : lifetime
      const access = ['probe', 'understand', 'download'].includes(action) ? revision() : null
      const signal = access ? AbortSignal.any([caller, access]) : caller
      let lease
      try {
        if (signal?.aborted) return { ok: false, message: '已取消' }
        if (action === 'status' || action === 'cancel') return session.inspect(sessionKey, args.jobId, action === 'cancel')
        const cfg = await loadConfig()
        if (Number(args?.canvas) > 0) cfg.sheetCanvas = Math.min(4096, Math.max(256, Math.round(Number(args.canvas))))
        const doProbe = async () => {
          const url = String(args?.url || '').trim()
          const stream = String(args?.streamUrl || '').trim()
          if (stream) return probeByStream(stream, args.referer || defaultReferer(url || stream), '', signal)
          webUrl(url)
          return probe(url, signal)
        }
        if (action === 'probe') {
          const p = await doProbe()
          signal?.throwIfAborted()
          return p.ok ? describeProbe(p) : { ok: false, message: safeText(p.message) }
        }

        /* ---------------- understand ---------------- */
        if (action === 'understand') {
          const p = await doProbe()
          if (!p.ok) return { ok: false, message: safeText(p.message) }
          p.title = safeText(p.title)
          if (signal?.aborted) return { ok: false, message: '已取消' }

          // 浏览器兜底源没有时长：对直链用 ffprobe 补一次，否则 planFrames(0) 只会抽 1 帧。
          if (p.source === 'browser' && !(Number(p.duration) > 0)) {
            const bv = p.info?.videos?.[0]
            if (bv?.url) {
              const hdrB = p.info?.headers || {}
              const refB = String(hdrB.referer || hdrB.Referer || '') || defaultReferer(String(args?.url || ''))
              const stB = await probeByStream(bv.url, refB, '', signal)
              if (stB.ok && Number(stB.duration) > 0) p.duration = Number(stB.duration)
            }
          }

          const plan = planFrames(p.duration, cfg, args)
          lease = await evidence.begin()
          const { id: vid, dir: outDir } = lease

          const url = String(args?.url || '').trim()
          const streamUrl = String(args?.streamUrl || '').trim()
          const referer = String(args?.referer || '') || defaultReferer(url || streamUrl)
          const imgList = (p.images && p.images.length) ? p.images : []
          const hasVideoTrack = Boolean(p.info && p.info.videos && p.info.videos.length)
          if (imgList.length > 0 && !hasVideoTrack) {
            const hdrI = nativeHeaders(p.source)
            const refI = hdrI.referer || referer
            const uaI = hdrI.ua || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
            const framesI = []
            let failI = 0
            for (let i = 0; i < imgList.length; i += 1) {
              if (signal?.aborted) break
              const im = imgList[i]
              try {
                const { body: buf } = await fetchArtwork(im.url, { 'User-Agent': uaI, Referer: refI }, signal)
                const ext = imageExtFrom(buf)
                const pth = join(outDir, `img${String(i + 1).padStart(2, '0')}${ext}`)
                await writeFile(pth, buf)
                framesI.push({ t: i + 1, path: pth, label: '#' + (i + 1) })
              } catch { failI += 1 }
            }
            if (signal?.aborted) return { ok: false, message: '已取消' }
            if (framesI.length === 0) return { ok: false, message: '图文图片全部下载失败（链接可能已过期或需要登录）' }
            const sheetsI = await composeSheets(framesI, outDir, cfg, signal)
            signal?.throwIfAborted()
            await evidence.add(sessionKey, {
              id: vid, kind: 'images', title: safeText(p.title), platform: p.platform, duration: 0,
              workDir: outDir,
              sheets: sheetsI.map((s) => ({ index: s.index, path: s.path, times: s.times })),
              frames: framesI.map((f) => ({ t: f.t, path: f.path })),
              createdAt: new Date().toISOString(), lastAccess: new Date().toISOString(),
            })
            const timelineI = sheetsI.map((s) => `宫格${s.index}：${s.times.map((t) => '#' + t).join(' / ')}`).join('\n')
            const descI = safeText(p.info?.desc || p.info?.description, 2000)
            return {
              ok: true,
              message: [
                `已下载图文图片 ${framesI.length} 张${failI ? `（失败 ${failI} 张）` : ''}`,
                `生成宫格 ${sheetsI.length} 张：`,
                ...sheetsI.map((s) => `  ${s.path}`),
                '',
                '原始图片：',
                ...framesI.slice(0, 20).map((f) => `  ${f.path}`),
                framesI.length > 20 ? `  …（共 ${framesI.length} 张，目录 ${outDir}）` : '',
                '',
                '宫格对应：',
                timelineI,
                descI ? `\n原文描述：\n${descI}` : '',
                '',
                '用 read_image 读宫格或原图来理解这条图文内容（注意：这是图文作品，不是视频）。',
                `videoId：${vid}`,
              ].filter(Boolean).join('\n'),
              videoId: vid,
              title: p.title,
              duration: '0',
              sheetPaths: sheetsI.map((s) => s.path).join('\n'),
              timeline: timelineI,
            }
          }


          let grabbed
          const nativeV = (p.info && p.info.videos && p.info.videos[0] && p.info.videos[0].url) ? p.info.videos[0] : null
          if (streamUrl) {
            grabbed = await grabFromDirect(streamUrl, plan.times, outDir, cfg, referer, '', signal)
          } else if (nativeV) {
            // 原生引擎直链（B站 / 抖音 / 小红书），带对应平台的 Referer/UA
            const hdr = nativeHeaders(p.source)
            const extra = hdr.ua ? `User-Agent: ${hdr.ua}` : ''
            const hdrRef = hdr.referer || referer
            grabbed = await grabFromDirect(nativeV.url, plan.times, outDir, cfg, hdrRef, extra, signal)
            if (!grabbed.ok || grabbed.times.length < plan.times.length * 0.6) {
              const backup = (nativeV.backups || []).find((u) => u && u !== nativeV.url)
              if (backup) {
                const alt2 = await grabFromDirect(backup, plan.times, outDir, cfg, hdrRef, extra, signal)
                if (alt2.ok && alt2.times.length > grabbed.times.length) grabbed = alt2
              }
            }
          } else {
            // 先探一下直链，能拿就用 seek（快）；否则直接走代理片
            const resolved = await resolveYtdlp()
            let direct = ''
            if (resolved.kind !== 'none') {
              const base = await ytdlpBaseArgs()
              const { cmd, args, env } = ytdlpInvocation(resolved, [
                ...base, '-g', '-f', 'bv*[height<=1080]/b', '--no-playlist', '--', url,
              ])
              const g = await run(cmd, args, 120000, env, signal)
              if (g.code === 0) {
                direct = g.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || ''
              }
            }
            if (direct) {
              grabbed = await grabFromDirect(direct, plan.times, outDir, cfg, referer, '', signal)
              if (!grabbed.ok || grabbed.times.length < plan.times.length * 0.6) {
                const alt = await grabByProxy(url, plan.times, outDir, cfg, p.duration, signal)
                if (alt.ok && alt.times.length > grabbed.times.length) grabbed = alt
              }
            } else {
              grabbed = await grabByProxy(url, plan.times, outDir, cfg, p.duration, signal)
              if (!grabbed.ok && !signal?.aborted) grabbed = await grabBySegments(url, plan.times, outDir, cfg, signal)
            }
          }
          if (signal?.aborted) return { ok: false, message: '已取消' }

          // 缺帧补齐：直链定位偶发失败时，用低清代理片把那几帧补回来（保证完整性）
          if (url && !streamUrl && grabbed.ok && grabbed.times.length < plan.times.length) {
            const missing = plan.times.filter((t) => !grabbed.times.includes(t))
            if (missing.length > 0) {
              const fill = await grabByProxy(url, missing, outDir, cfg, p.duration, signal)
              if (fill.ok) {
                grabbed = {
                  ...grabbed,
                  times: [...grabbed.times, ...fill.times].sort((a, b) => a - b),
                  failed: missing.filter((t) => !fill.times.includes(t)),
                  mode: `${grabbed.mode}+补${fill.times.length}`,
                }
              }
            }
          }
          if (signal?.aborted) return { ok: false, message: '已取消' }

          if (!grabbed.ok) {
            return {
              ok: false,
              message: `抽帧失败：${safeText(grabbed.reason) || '未知'}\n排查：cookiesFile 是否有效、ffmpeg 是否可用、直链是否已过期。`,
            }
          }

          const frames = grabbed.times.map((t) => ({
            t,
            path: join(outDir, `f${String(t).padStart(5, '0')}.jpg`),
          })).filter((f) => existsSync(f.path))

          const sheets = await composeSheets(frames, outDir, cfg, signal)
          if (!sheets.length) throw new Error('未生成宫格')
          signal?.throwIfAborted()
          await evidence.add(sessionKey, {
            id: vid,
            title: p.title,
            platform: p.platform,
            duration: p.duration,
            workDir: outDir,
            sheets: sheets.map((s) => ({ index: s.index, path: s.path, times: s.times })),
            frames: frames.map((f) => ({ t: f.t, path: f.path })),
            interval: plan.interval,
            createdAt: new Date().toISOString(),
            lastAccess: new Date().toISOString(),
          })

          const timeline = sheets.map(
            (s) => `宫格${s.index}：${s.times.map((t) => fmtTime(t)).join(' / ')}`,
          ).join('\n')

          return {
            ok: true,
            message: [
              `已抽帧 ${frames.length} 张（${plan.interval ? `间隔约 ${plan.interval}s，` : ''}方式 ${grabbed.mode || '分段'}${frames.length < plan.times.length ? `，缺 ${plan.times.length - frames.length} 帧` : ''}）`,
              `生成宫格 ${sheets.length} 张：`,
              ...sheets.map((s) => `  ${s.path}`),
              '',
              '时间轴：',
              timeline,
              '',
              '用 read_image 读这些宫格来理解内容。',
              `videoId：${vid}`,
            ].join('\n'),
            videoId: vid,
            title: p.title,
            duration: String(p.duration),
            sheetPaths: sheets.map((s) => s.path).join('\n'),
            timeline,
          }
        }

        /* ---------------- zoom ---------------- */
        if (action === 'zoom') {
          const vid = String(args?.videoId || '').trim()
          lease = await evidence.acquire(sessionKey, vid)
          if (!lease) return { ok: false, message: '找不到该记录，请先 understand 或用 list 查看。' }
          const { rec } = lease
          const sheetIdx = args?.sheetIndex ?? 1
          const cellIdx = args?.cellIndex ?? 1
          if (![sheetIdx, cellIdx].every(i => Number.isInteger(i) && i > 0)) throw new Error('宫格和单元编号必须是正整数')
          const sheet = rec.sheets.find((s) => s.index === sheetIdx)
          if (!sheet) return { ok: false, message: `没有第 ${sheetIdx} 张宫格（共 ${rec.sheets.length} 张）` }
          if (cellIdx < 1 || cellIdx > sheet.times.length) {
            return { ok: false, message: `第 ${sheetIdx} 张只有 ${sheet.times.length} 格` }
          }
          const t = sheet.times[cellIdx - 1]
          const frame = rec.frames.find((f) => f.t === t)
          if (!frame || !await contained(rec.workDir, frame.path)) {
            return { ok: false, message: `时间 ${fmtTime(t)} 的原始帧不在了，请重新 understand。` }
          }
          const ff = await findFfmpeg()
          if (!ff) return { ok: false, message: '找不到 ffmpeg' }
          const out = join(rec.workDir, `zoom_s${sheetIdx}_c${cellIdx}.png`)
          const tmp = await mkdtemp(join(rec.workDir, '.zoom-'))
          try {
            const target = join(tmp, 'frame.png')
            const r = await run(ff, [
              '-n', '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file',
              '-max_pixels', '67108864', '-i', frame.path, '-frames:v', '1', '-vf',
              "scale='min(6144,iw*3)':'min(6144,ih*3)':force_original_aspect_ratio=decrease:flags=lanczos", target,
            ], 60000, null, signal)
            signal?.throwIfAborted()
            if (r.code !== 0 || !existsSync(target)) throw new Error(`放大失败：${cleanError(r.stderr)}`)
            await rename(target, out)
          } finally { await rm(tmp, { force: true, recursive: true, maxRetries: 3 }) }
          return {
            ok: true,
            message: `已放大 宫格${sheetIdx} 第${cellIdx}格${rec.kind === 'images' ? '（第 ' + t + ' 张图' : '（时间 ' + fmtTime(t) + '）'}，最多 3×）：\n${out}\n用 read_image 读取。`,
            imagePath: out,
          }
        }

        /* ---------------- download ---------------- */
        if (action === 'download') {
          const url = String(args?.url || '').trim()
          const p = await doProbe()
          signal.throwIfAborted()
          if (!p.ok) return { ok: false, message: safeText(p.message) }
          const job = await download({ url, info: p.info || p, args, signal, config: cfg })
          if (caller.aborted) cancelJob(job.id)
          return session.started(sessionKey, job)
        }
        /* ---------------- list ---------------- */
        if (action === 'list') {
          const items = await evidence.list(sessionKey)
          if (items.length === 0) return { ok: true, message: '本会话还没有理解过视频。' }
          return {
            ok: true,
            message: `本会话已理解 ${items.length} 个：\n` + items.map(
              (v) => `- ${v.title || v.id}\n  id=${v.id}  时长=${fmtTime(v.duration)}  宫格=${v.sheets.length}  ${String(v.createdAt).slice(0, 16)}`,
            ).join('\n'),
          }
        }

        /* ---------------- cleanup ---------------- */
        if (action === 'cleanup') {
          const keepId = String(args?.videoId || '')
          const pruned = await evidence.cleanup(sessionKey, keepId, cfg.workTtlHours)
          const n = pruned.manual
          const extra = pruned && (pruned.entries + pruned.orphans) > 0
            ? ` 另外清理过期记录 ${pruned.entries} 条、孤儿工作目录 ${pruned.orphans} 个。` : ''
          return { ok: true, message: `清理了 ${n} 个视频的临时文件${keepId ? `（保留 ${keepId}）` : ''}。${extra}` }
        }

        return { ok: false, message: `未知 action：${action}` }
      } catch (e) {
        if (access?.aborted && !caller.aborted) return { ok: false, message: safeText(access.reason.message) }
        return { ok: false, message: caller.aborted ? '已取消' : '执行出错：' + safeText(e?.message ?? e) }
      } finally {
        if (lease) await lease.release()
      }
    },
  }
}

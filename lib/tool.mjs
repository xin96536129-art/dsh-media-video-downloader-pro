import { webUrl } from './media.mjs'
import { exactPreviews, sessionJobs, safeText } from './protocol.mjs'
import { digest } from './sources/manifest.mjs'
import { cancelJob } from './jobs.mjs'
import { defaultReferer, probeByStream } from './probe.mjs'
import { evidence, loadConfig } from './runtime.mjs'

const TOOL_DESCRIPTION = `DSH-Video-downloader-lens-pro：解析或保存视频和图集。probe 列出 variantId、audioId。理解 B站、抖音、小红书作品直接用 video_observe.open；其他已授权解析结果及已保存任务如返回 observeSource，可用它单独申请观察。解析不代表已看过。
只在用户明确要求保存时 download；返回 jobId 表示已启动，不是已保存。用 status 确认文件或部分失败，cancel 请求取消。list、cleanup 仅管理本会话的旧版临时记录，不删除下载成品。`

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['probe', 'understand', 'zoom', 'download', 'status', 'cancel', 'list', 'cleanup'],
      description: 'probe 解析 | download 保存 | status 查询 | cancel 取消 | list 旧记录 | cleanup 清理旧记录；understand、zoom 已迁移，调用只返回提示',
    },
    url: { type: 'string', description: '视频链接（http 或 https）' },
    streamUrl: { type: 'string', description: '视频直链（yt-dlp 解析不了时用浏览器获取后传入）' },
    audioUrl: { type: 'string', description: '音频直链（DASH 双流，下载合并时用）' },
    referer: { type: 'string', description: '直链访问所需 Referer，默认按站点推断' },
    jobId: { type: 'string', description: '本会话 download 返回的任务 ID，status / cancel 必填' },
    videoId: { type: 'string', description: 'cleanup 时传入表示保留这条旧记录' },
    // Historical clients can still submit their old call and see the migration notice.
    startSec: { type: 'number' }, endSec: { type: 'number' }, maxFrames: { type: 'integer' },
    intervalSec: { type: 'number' }, canvas: { type: 'integer' }, sheetIndex: { type: 'integer' }, cellIndex: { type: 'integer' },
    preset: { type: 'string', enum: ['highest', 'fhd', 'hd', 'sd'], description: 'download 画质上限：highest 最高 | fhd 1080P | hd 720P | sd 480P' },
    variantId: { type: 'string', description: 'download 可选：本会话同一输入 probe 返回的短期 qualityJson[].id / assets.videos[].id；精确流优先于 preset，勿传平台裸 ID' },
    mode: { type: 'string', enum: ['video', 'audio'], description: 'download：video 下载视频（默认）| audio 仅下载音频 MP3（仅 B站 / yt-dlp）' },
    cover: { type: 'boolean', description: 'download 时是否同时保存封面' },
    audioId: { type: 'string', description: 'B站音轨短期 ID（同一次 probe 的 assets.audios[].id）；不填按清单选主音轨' },
  },
  required: ['action'],
}
const OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    ok: { type: 'boolean' }, message: { type: 'string' }, title: { type: 'string' }, duration: { type: 'string' },
    qualities: { type: 'string' }, qualityJson: { type: 'string' }, filePath: { type: 'string' },
    jobId: { type: 'string' }, status: { type: 'string' }, partial: { type: 'boolean' },
    infoJson: { type: 'string' }, source: { type: 'string' }, observeSource: { type: 'string' },
  },
  required: ['ok', 'message'],
}

/** Kept for permanent downloads and the legacy panel only. Never used for observation. */
function sessionKeyFromExec(exec, ctx) {
  const a = exec?.agent
  const id = a?.session?.id || a?.sessionId || a?.session?.sessionId || exec?.session?.id || exec?.sessionId
  if (id) return String(id)
  try {
    const s = ctx?.get?.('session')
    const legacy = s?.id || s?.sessionId || s?.session?.id
    if (legacy) return String(legacy)
  } catch { /* ignore */ }
  return 'default'
}

export function createTool(ctx, { probe, download, revision, lifetime, sources, beforeProbe }) {
  const session = sessionJobs()
  const previews = exactPreviews(lifetime)
  return {
    name: 'video_lens', description: TOOL_DESCRIPTION, parameters: PARAMETERS,
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => [{ type: 'text', text: value.message }] },
    presentCall: args => ({ card: 'generic', title: `DSH-Video-downloader-lens-pro · ${({
      probe: '解析', understand: '迁移提示', zoom: '迁移提示', download: '下载', status: '进度', cancel: '取消', list: '列表', cleanup: '清理',
    })[args?.action] || '操作'}`, kind: 'other' }),
    execute: async (args, exec) => {
      const action = String(args?.action || 'probe')
      if (action === 'understand' || action === 'zoom') {
        return { ok: false, message: '旧版理解入口已关闭，未取得素材。请用 video_observe.open，待完成后以 read 读取原件或局部。旧宫格 ID 不能用作新版本。' }
      }
      const sessionKey = sessionKeyFromExec(exec, ctx)
      const caller = exec?.signal ? AbortSignal.any([exec.signal, lifetime]) : lifetime
      const access = ['probe', 'download'].includes(action) ? revision() : null
      const signal = access ? AbortSignal.any([caller, access]) : caller
      let probing, projection
      try {
        if (signal.aborted) return { ok: false, message: '已取消' }
        const owner = exec?.agent?.id === exec?.agent?.session?.id ? exec?.agent?.session : undefined
        if (action === 'status' || action === 'cancel') {
          const result = session.inspect(sessionKey, args.jobId, action === 'cancel')
          if (result.ok && action === 'status' && sources?.saved(args.jobId, owner)) {
            result.observeSource = `download:${args.jobId}`
            result.message += `\n可对已保存成品另行授权观察：source=${result.observeSource}（不代表平台最高档）。`
          }
          return result
        }
        const cfg = await loadConfig()
        if (action === 'probe' || action === 'download') {
          const url = String(args?.url || '').trim()
          const stream = String(args?.streamUrl || '').trim()
          if (!stream) webUrl(url)
          if (action === 'probe' && !stream && owner) {
            probing = beforeProbe?.(owner, url, access)
            if (probing?.prior) return probing.prior
          }
          const scope = digest([sessionKey, url, stream, args.audioUrl ?? '', args.referer ?? ''])
          if (action === 'download' && (args.pick != null || sessionKey === 'default' && (args.variantId || args.audioId))) {
            return { ok:false, message:'请在原会话中重新解析后选择' }
          }
          const check = action === 'download' && previews.order(args, scope, access)
          const p = stream ? await probeByStream(stream, args.referer || defaultReferer(url || stream), '', signal) : await probe(url, signal)
          signal.throwIfAborted()
          if (!p.ok) return { ok: false, message: safeText(p.message) }
          if (action === 'probe') {
            const result = previews.issue(p, scope, access)
            const ref = !stream && sources?.offer(p, url, owner, access)
            if (ref) {
              result.observeSource = ref
              result.message += `\nvideo_observe.open 可用 source=${ref} 单独申请核验（限本会话、5 分钟、一次）。`
            } else result.message += '\n没有可直接交接的候选；仅支持的纯作品链接可另行核验。解析不是观察。'
            projection = result
            return result
          }
          let manifest
          const job = await download({ url, info: p.info || p, args:check ? check(p) : args, signal, config: cfg, selected: value => { manifest = value } })
          sources?.remember(job.id, owner, access, manifest)
          if (caller.aborted) cancelJob(job.id)
          return session.started(sessionKey, job)
        }
        if (action === 'list') {
          const items = await evidence.list(sessionKey)
          return { ok: true, message: `本会话旧版临时记录 ${items.length} 个（仅供清理）：` + items.map(v => `\nid=${v.id}`).join('') }
        }
        if (action === 'cleanup') {
          const pruned = await evidence.cleanup(sessionKey, String(args?.videoId || ''), cfg.workTtlHours)
          return { ok: true, message: `清理了 ${pruned.manual} 个旧版临时记录，另清理过期 ${pruned.entries} 个、孤儿目录 ${pruned.orphans} 个。` }
        }
        return { ok: false, message: '未知操作' }
      } catch (e) {
        if (access?.aborted && !caller.aborted) return { ok: false, message: safeText(access.reason.message) }
        return { ok: false, message: caller.aborted ? '已取消' : '执行出错：' + safeText(e?.message ?? e) }
      } finally { probing?.finish?.(projection) }
    },
  }
}

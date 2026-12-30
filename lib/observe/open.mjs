// Admit the exact pinned plan against live disk and memory, then reserve again
// in the writer. The caller cannot specify a byte allowance or waive the check.
import { workKey } from '../sources/index.mjs'
import { routes } from '../sources/manifest.mjs'
import { requestDetail } from '../sources/request.mjs'
import { loadConfig, WORK_DIR } from '../runtime.mjs'
import { fail, resolvePlan, ingest } from './ingest.mjs'
import { overlapsPrivate } from './paths.mjs'
import { scratch } from './resources.mjs'
import { failureDetail, safeCode } from './store.mjs'

const MiB = 1024 ** 2, planTtl = 300_000
const native = new Set(['douyin', 'bilibili', 'xhs'])
const direct = id => workKey(`https://www.douyin.com/video/${id}`)
const elapsed = start => Math.max(0, Math.round(performance.now() - start))
const totalMiB = bytes => Math.ceil(bytes / MiB * 10) / 10

function scopeOf({ type, platform, hosts }) {
  if (type === 'bilibili') return '可使用已配置的本站登录。'
  if (type === 'douyin') return '含字节跳动匿名访客登记，不读账号。'
  if (type === 'probe') return `仅复用 ${platform} 候选${hosts ? '，限公开站点 ' + hosts.join('、') : ''}，不重跑提取器或发送登录信息。`
  if (type === 'download') return '只复制已保存成品，不代表平台最高档。'
  return ''
}

function prompt(source, route, batch, notice) {
  const { platform } = route
  const how = `先核验清单和旁轨（最多 64 MiB 响应体${['douyin','xhs','probe'].includes(route.type) ? '，必要时请求首字节核验' : ''}）。按清单实际大小动态取件，含附轨。`
  const recovery = ['douyin','xhs','bilibili','ytdlp','browser'].includes(platform) ?
    '断流且证据充分时，本任务限一次向原地址凭同一强版本标识请求未收尾段，不整件重试。' : ''
  const delivery = batch ? `允许本次任务按需将这一个版本的目录、原文、查询结果、原画/局部/预览（含拼图）、字幕、本地转写、声音测量、分析、定位和覆盖缺口交给同一会话的 ${batch.provider}/${batch.model}？可能外发，宿主可留存、重发或分叉；释放不能撤回历史。${notice}限本轮、从请求起最多 1 小时及会话本批剩余额度（上限 128 页、512 图按原位置计、128 MiB、约 10 分钟读取处理）。图片卸载另行确认。` : '不授权交给模型；按页另行确认。'
  return `允许完整取得 ${source} 并在本机连续分析声画？${scopeOf(route)}${how}完整写入本地并以 SHA-256 固定版本后再分析。${recovery}另留 ${scratch / MiB} MiB 临时余量，动态核验磁盘和内存，资源不足停止，不降质。仅当前会话，暂存最长 24 小时，不是永久下载。${delivery}`
}

function summary({ approval, preflight, setup }, counts) {
  return `审批 ${approval} ms、准备 ${setup} ms、预检 ${preflight} ms（${counts.preflightRequests} 请求）`
}

export function createOpener(ctx, { sources, store, delivery, authorize, decoders, attachmentNotice, bad }) {
  let resolving = 0

  function previous(attempt, key, source) {
    if (attempt.failure) return { ...attempt.failure, message: `${attempt.failure.message}（本轮已有结论，未重试。）` }
    if (source !== attempt.source && (source.startsWith('probe:') || attempt.source.startsWith('probe:'))) {
      return { ok: false, code: 'SOURCE_MISMATCH', message: `此作品已有申请，未核验新入口是否同版，不能换票接管。${attempt.jobId ? '请核对原任务 ' + attempt.jobId : '请等待原申请。'}` }
    }
    if (attempt.jobId) {
      const failed = store.failures?.(key).find(row => row.jobId === attempt.jobId)
      if (failed) {
        return { ok: false, code: failed.code,
          message: `原任务失败（未重试）：jobId=${failed.jobId}，阶段 ${failed.phase}，${failed.code}。可查看 video_observe read(id=jobId) 的受限失败摘要；勿重新解析。` }
      }
      const job = store.list(key).find(row => row.jobId === attempt.jobId)
      if (!job) return { ok: false, code: 'NOT_FOUND', message: '原任务已结束或释放。核对上次 job_output，不要重新解析。' }
      return { ok: true, jobId: job.jobId, message: `复用本轮原任务 jobId=${job.jobId}（${job.state}），授权范围不变。${job.mediaId ? '直接 read。' : '等 job_output，不重开。'}` }
    }
    return { ok: false, code: 'NOT_READY', message: '本轮同一来源已申请，未重复启动；请核对原调用，不要改用 probe 重试。' }
  }

  // Keep only a handle, not a second catalog or a replayable delivery. The
  // save action must still resolve and verify its own selection independently.
  function liveProbe(turn, key) {
    const row = turn?.probes?.get(key)
    if (row && (row.access.aborted || row.until <= performance.now())) turn.probes.delete(key)
    else return row
  }

  function beforeProbe(session, url, access) {
    const turn = delivery.current(session)
    if (!turn) return
    const key = workKey(url), row = turn.attempts.get(key)
    const stop = message => ({ prior: { ok: false, message } })
    if (row?.failure) return stop(`本轮该作品观察已停止（${row.failure.code}），未重新解析。请说明原始失败原因，勿更换入口重试。`)
    if (row?.jobId) return stop(`已有原任务 jobId=${row.jobId}，未重新解析。请核对 job_output；仅在成功后读取，不用新候选替代。`)
    if (row) return stop('该作品已有观察申请，未重新解析。请先核对原调用。')
    if (![...native].some(k => routes[k].match.test(url))) return
    const prior = liveProbe(turn, key)
    if (prior) return stop(`本轮该作品${prior.pending ? '正在解析' : prior.until ? '已解析' : '解析未成功'}，未重新解析。请核对原调用；原精确选项仅限原输入。`)
    turn.probes ??= new Map()
    if (turn.probes.size >= 48) return stop('本轮解析次数已达上限，未重新解析。')
    const attempt = { access, pending: true }
    turn.probes.set(key, attempt)
    return { finish(result) {
      attempt.pending = false
      if (result?.ok) {
        attempt.until = performance.now() + planTtl
        attempt.ref = result.observeSource
        if (attempt.ref) {
          try {
            const { workId } = sources.lookup(attempt.ref, session)
            if (workId && !liveProbe(turn, direct(workId))) turn.probes.set(direct(workId), attempt)
          } catch { /* an evicted ticket has no usable alias */ }
        }
      }
    } }
  }

  async function acquire({ source, delivery: mode }, exec, key, usage, hostCheck) {
    const turn = delivery.active(exec), session = exec.agent.session, jobs = ctx.get?.('jobs')
    if (!jobs?.start) fail('JOB_CONTROLLER_UNAVAILABLE')
    const route = sources.lookup(source, session)
    // A ticket created for a native link cannot restart a failed direct open.
    // Local files can change independently; do not merge different imports.
    const remoteKey = native.has(route.platform) && (route.originKey ?? workKey(source))
    const prior = remoteKey && (turn?.attempts.get(remoteKey) || route.workId && turn?.attempts.get(direct(route.workId)))
    if (prior) return previous(prior, key, source)
    const preview = native.has(route.type) && liveProbe(turn, remoteKey)
    if (preview?.pending) return bad('NOT_READY', '同轮解析尚未完成，未重复请求。请等待原调用。')
    if (preview?.ref) {
      let candidate
      try { candidate = sources.lookup(preview.ref, session) } catch { /* expired or evicted */ }
      if (candidate?.platform === route.platform) return { ok: false, code: 'CANDIDATE_AVAILABLE',
        message: `已有短期候选，未重新解析。若要观察该候选，请用 source=${preview.ref} 单独申请核验；候选不证明同版。` }
    }
    if (resolving >= 2 || usage.opens >= 24) fail('BUDGET_EXCEEDED')
    const attempt = { source }
    if (remoteKey && turn) {
      if (turn.attempts.size >= 48) fail('BUDGET_EXCEEDED')
      turn.attempts.set(remoteKey, attempt)
      if (route.workId) turn.attempts.set(direct(route.workId), attempt)
    }
    let duplicate
    const onWork = id => {
      if (!turn || route.type !== 'douyin' || !/^\d{15,25}$/.test(id)) return
      const alias = direct(id), existing = turn.attempts.get(alias)
      if (existing && existing !== attempt) {
        duplicate = existing
        turn.attempts.set(remoteKey, existing)
        fail('SOURCE_MISMATCH')
      }
      turn.attempts.set(alias, attempt)
    }
    const stats = { approval: 0, setup: 0, preflight: 0 }
    const counts = { preflightRequests: 0 }
    let phase = '准备'
    const timer = async (field, stage, fn) => {
      phase = stage
      const begin = performance.now()
      try { return await fn() } finally { stats[field] += elapsed(begin) }
    }
    const planAbort = new AbortController(), abort = () => planAbort.abort()
    key.signal.addEventListener('abort', abort, { once: true })
    resolving++
    try {
      const config = await timer('setup', '检查配置', loadConfig)
      key.signal.throwIfAborted()
      const batch = !hostCheck && mode === 'task' && delivery.propose(exec, usage)
      const valid = () => {
        key.signal.throwIfAborted()
        hostCheck?.()
        if (turn && turn !== delivery.active(exec)) fail('APPROVAL_UNAVAILABLE')
        if (batch) delivery.validate(batch, exec, usage)
      }
      valid()
      if (!hostCheck) {
        const approvalSignal = AbortSignal.any([key.signal, ...(turn ? [turn.end.signal] : [])])
        await timer('approval', '审批', () => authorize(ctx, exec, prompt(source, route, batch, attachmentNotice), approvalSignal))
      }
      valid()
      if (usage.opens >= 24) fail('BUDGET_EXCEEDED')
      usage.opens++
      const tools = await timer('setup', '本地资源', async () => {
        if (await overlapsPrivate([WORK_DIR, config.downloadDir], true)) fail('STORAGE_UNAVAILABLE')
        return decoders()
      })
      valid()
      const signal = AbortSignal.any([planAbort.signal, key.revision])
      const prepared = await timer('preflight', '清单与媒体预检', () => resolvePlan(source, {
        signal, sources, session, counts, onWork, attachments: ctx.get?.('attachments'), inbox: process.env.VLENS_OBSERVE_INBOX,
        config,
      }))
      valid()
      const stamp = performance.now()
      const { bytes, manifest, plan } = prepared
      const { indexLimit } = await timer('setup', '资源核验', () => store.quote(bytes + scratch, signal))
      valid()
      const label = `${manifest.platform} 清单 ${manifest.version.slice(0,16)}，${plan.items.length} 项，${totalMiB(bytes)} MiB`
      phase = '启动暂存'
      if (elapsed(stamp) >= planTtl) fail('VERSION_CHANGED')
      prepared.elapsedMs = { ...stats }
      const { jobId } = await store.start({ ...key, signal, jobs, indexLimit, metrics: true, timings: prepared.elapsedMs, task: async task => {
        const snapshot = await ingest(prepared, task, tools, { resume: prepared.canResume === true })
        if (batch) delivery.bind(snapshot, batch)
        return snapshot
      } })
      attempt.jobId = jobId
      return { ok: true, jobId, message: `jobId=${jobId} · ${label} · ${summary(stats, counts)} · ${hostCheck ? '由 DSH 审查每次调用' : batch ? '本轮同版有限观察' : '逐页确认'}。等 job_output 完成后 read(id=jobId) 查原件，勿再次解析。` }
    } catch (err) {
      if (duplicate && !key.signal.aborted) return previous(duplicate, key, source)
      const code = key.signal.aborted ? 'CANCELLED' : safeCode(err, 'OPERATION_FAILED')
      const detail = key.signal.aborted ? code : failureDetail(err, code)
      const result = !key.signal.aborted && requestDetail(err) ? { ok: false, code, message: detail } : bad(code, detail)
      result.message += ` · 停在${phase}；${summary(stats, counts)}。未创建任务，勿改用 probe 或重复 open。`
      attempt.failure = { ...result }
      return result
    } finally {
      resolving--
      key.signal.removeEventListener('abort', abort)
    }
  }
  return { acquire, beforeProbe }
}

/** DSH composition root. No request, selection or login state at module scope. */
import { createPanelApi } from './http/index.mjs'
import { createDownloader } from './downloads.mjs'
import { createRecovery } from './recovery.mjs'
import { createTool } from './tool.mjs'
import { createMediaAccess } from './media-access.mjs'
import { sourceGateway } from './sources/index.mjs'
import { createObserver } from './observe/index.mjs'
import { cancelAllJobs } from './jobs.mjs'
import { listDownloads, readState } from './panel-info.mjs'
import { defaultReferer, universalProbe } from './probe.mjs'
import { WORK_DIR, evidence, loadConfig, readSettings, persistSettings, clearSecrets, findFfmpeg, run, ytdlpRuntime } from './runtime.mjs'
import { clearCredentials } from './engines/acquire.mjs'

export const name = 'dsh-media-video-downloader-pro'
export const inject = ['tools', 'webServer']

async function pruneExpired() {
  return evidence.cleanup(null, '', (await loadConfig()).workTtlHours)
}

export function apply(ctx) {
  const lifetime = new AbortController()
  const access = createMediaAccess(loadConfig)
  const sources = sourceGateway({ probe: (url, signal) => universalProbe(url, signal, access), revision: access.revision, lifetime: lifetime.signal })
  const recovery = createRecovery()
  const download = createDownloader({ loadConfig, findFfmpeg, defaultReferer, run, ytdlpRuntime, receipts: recovery.receipts })
  ctx.effect(() => () => { lifetime.abort(); cancelAllJobs(); clearCredentials(); clearSecrets() })
  const { tool: observe, beforeProbe } = createObserver(ctx, { sources, revision: access.revision, lifetime: lifetime.signal })
  const tool = createTool(ctx, { sources, probe: sources.probe, download, beforeProbe, revision: access.revision, lifetime: lifetime.signal })
  ctx.effect(() => ctx.tools.register(observe))
  ctx.effect(() => ctx.tools.register(tool))

  const webServer = ctx.get?.('webServer')
  if (typeof webServer?.register === 'function') {
    const panel = createPanelApi({
      loadConfig, readSettings, persistSettings, access, universalProbe: sources.probe, download,
      execute: tool.execute, readState, listDownloads, recovery, workDir: WORK_DIR,
    })
    ctx.effect(() => panel.dispose)
    ctx.effect(() => webServer.register(panel.route))
  }

  // 启动后按 workTtlHours 清理一次过期的理解记录与工作目录（不阻塞注册）。
  // 测试台可设 VLENS_NO_AUTOPRUNE=1，避免带着真实 DSH_HOME 的冒烟脚本误触发清理。
  if (!process.env.VLENS_NO_AUTOPRUNE) {
    ctx.effect(() => {
      const timer = setTimeout(() => { pruneExpired().catch(() => {}) }, 1500)
      timer.unref?.()
      return () => clearTimeout(timer)
    })
  }
}

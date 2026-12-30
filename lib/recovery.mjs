import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rmdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { STATE_ROOT } from './engines/paths.mjs'
import { createLedger } from './ledger.mjs'
import { recycleFile } from './recycle.mjs'
import { legacyUrl, makeOrigin, replayArgs, validOrigin } from './origin.mjs'
import { safeText } from './protocol.mjs'

// Neither session evidence nor the expiring observation cache. Only the owner
// panel can enumerate the profile's receipts or request another transfer.
function receiptDirectory() {
  const scope = createHash('sha256').update(process.env.DSH_PROFILE || 'desktop').digest('hex')
  return join(STATE_ROOT, `downloads-${scope}`)
}

export function createRecovery(dir = receiptDirectory(), recycle = recycleFile) {
  const ledger = createLedger(dir, validOrigin)
  const busy = new Set()

  async function list(options) {
    const page = await ledger.list(options)
    for (const row of page.items) {
      if (!row.recordId) row.legacyUrl = legacyUrl(row.name) || undefined
    }
    return page
  }

  // Private callback, never taken from JSON. A secondary persistence failure
  // cannot undo a committed download or fabricate a successful new binding.
  function receipts({ url, info, plan, root, recovery }) {
    const expected = recovery?.entry.origin
    if (expected && (plan.split || !isDeepStrictEqual(expected,
      makeOrigin({ url, info, plan, item: { kind: expected.spec.kind } })))) {
      throw new Error('当前环境无法按原规格保存，请查看来源后重新选择')
    }
    return async (job, signal) => {
      try {
        const directory = recovery?.root ?? root
        const seen = new Set()
        for (const item of job.items) {
          if (item.status !== 'done' || typeof item.file !== 'string' || !item.file) continue
          const path = resolve(directory, item.file)
          const key = process.platform === 'win32' ? path.toLowerCase() : path
          if (seen.has(key)) continue
          seen.add(key)
          const note = text => { item.note = [item.note, text].filter(Boolean).join('；') }
          const origin = expected ? (expected.spec.kind === item.kind ? expected : null) : makeOrigin({ url, info, plan, item })
          if (origin) {
            try {
              const saved = await ledger.save({ origin, file: item.file, title: plan.title, signal,
                root: directory, id: recovery?.entry.id })
              if (saved.warning) note(saved.warning)
              continue
            } catch { note('文件已保存，但来源记录未写入或更新') }
          } else if (['audio', 'video'].includes(item.kind)) note('此来源或规格不支持自动重新获取')
          // Cancellation can interrupt a transfer or its source hash, not undo files
          // already committed. Archive only filesystem metadata, never the transport.
          try { await ledger.archive({ root: directory, file: item.file }) }
          catch { note('文件已保存，但下载记录未写入，请检查存储权限') }
        }
      } finally { await recovery?.release() }
    }
  }

  async function run({ body, signal, requireOwner }, { loadConfig, universalProbe, download, revision }) {
    const { action, id } = body
    requireOwner()
    if (action === 'legacy') {
      const url = typeof body.text === 'string' && body.text.length <= 2048 && legacyUrl(body.text)
      return url ? { ok: true, url } : { ok: false, message: '无法唯一定位旧作品，请提供原始作品链接' }
    }
    const active = AbortSignal.any([signal, revision()])
    const guard = () => { requireOwner(); active.throwIfAborted() }
    if (action === 'remove') {
      const { rowId, target, confirm } = body
      if (confirm !== true || !['file','records','both','source','download'].includes(target)) return { ok:false, message:'请选择要删除的内容并确认' }
      try {
        const { downloadDir } = await loadConfig()
        guard()
        const key = ledger.rowKey(rowId, downloadDir)
        if (busy.has(key)) throw new Error('此记录正在处理，请稍后刷新')
        busy.add(key)
        try { await ledger.remove(rowId, downloadDir, target, guard, recycle) }
        finally { busy.delete(key) }
        return { ok:true }
      } catch (err) {
        requireOwner()
        return { ok:false, message:err.code ? '未能完成删除，请刷新列表并检查文件权限' : safeText(err.message) }
      }
    }
    if (!['fetch', 'relink'].includes(action) || typeof id !== 'string') return { ok: false, message: '无效的记录操作' }
    if (busy.has(id)) return { ok: false, message: '此记录正在处理，请稍后刷新' }
    busy.add(id)
    let handedOff = false, target
    async function release() {
      if (target) await rmdir(target).catch(() => {}) // empty, job-owned directory only
      busy.delete(id)
    }
    try {
      const config = await loadConfig(), root = config.downloadDir
      guard()
      if (action === 'relink') {
        if (typeof body.path !== 'string' || !body.path.trim()) throw new Error('请输入下载目录内的文件路径')
        await ledger.relink(id, body.path, root, guard)
        return { ok: true }
      }
      const entry = await ledger.get(id)
      if (!entry.origin) throw new Error('来源记录已删除')
      if (!await ledger.missing(id, root)) throw new Error('文件已存在，请刷新列表')
      guard()
      const { origin } = entry
      const result = await universalProbe(origin.url, active)
      guard()
      if (!result.ok) throw new Error(result.message || '来源暂时不可用，请检查作品状态或登录权限')
      const args = replayArgs(origin, result.info)
      // Never pass the old path or client options to a transfer engine. Even
      // if a moved file reappears during probing we cannot overwrite it.
      await mkdir(root, { recursive: true })
      target = await mkdtemp(join(root, 'recovered-'))
      guard()
      const job = await download({ url: origin.url, info: result.info, args, signal: active,
        config: { ...config, downloadDir: target }, recovery: { root, entry, release } })
      handedOff = true
      return { ok: true, job }
    } catch (err) {
      requireOwner()
      return { ok: false, message: err.code ? '无法重新获取或访问记录，请检查来源和目录权限' : safeText(err.message) }
    } finally { if (!handedOff) await release() }
  }
  return { list, receipts, run }
}

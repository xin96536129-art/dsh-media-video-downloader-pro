import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = await mkdtemp(join(tmpdir(), 'vlens-storage-'))
const work = join(root, 'shared'), home = join(root, 'home-a')
Object.assign(process.env, { DSH_HOME: home, VLENS_WORK_DIR: work, VLENS_NO_AUTOPRUNE: '1' })
const age = dir => utimes(dir, new Date(0), new Date(0))
const removed = dir => assert.rejects(stat(dir), { code: 'ENOENT' })

try {
  const { evidenceStore } = await import('../lib/storage.mjs')
  const state = join(home, 'video-lens')
  const a = evidenceStore(state, work)
  const b = evidenceStore(join(root, 'home-b', 'video-lens'), work)
  const saved = await a.begin()
  const record = { id: saved.id, workDir: saved.dir, lastAccess: new Date().toISOString() }
  await writeFile(join(saved.dir, 'frame.jpg'), 'fixture')
  await a.add('session', record)
  const interrupted = await a.begin()
  const unknown = join(work, 'vlens-' + randomUUID())
  await mkdir(unknown)
  for (const dir of [saved.dir, interrupted.dir, unknown]) await age(dir)

  // Different homes can share an OS temp directory but never one another's state files.
  assert.equal((await b.cleanup(null, '', 1)).orphans, 0, '不清理其他实例或无标记的目录')
  assert.equal((await a.cleanup(null, '', 1)).orphans, 0, '本实例跳过正在使用的目录')
  assert.match(await readFile(join(saved.dir, '.vlens-owner'), 'utf8'), /^[a-f0-9]{64}$/)
  await b.add('copied', record)
  assert.equal(await b.acquire('copied', saved.id), null, '复制的记录不授权访问其他实例的素材')
  await b.cleanup('copied', '', 1)
  assert.equal(await readFile(join(saved.dir, 'frame.jpg'), 'utf8'), 'fixture')
  const lease = await a.acquire('session', saved.id)
  assert.ok(lease)
  lease.release()

  // A restart drops in-memory leases, but ownership must survive it.
  const restarted = evidenceStore(state, work)
  assert.equal((await restarted.cleanup(null, '', 1)).orphans, 1)
  await removed(interrupted.dir)
  assert.ok((await stat(unknown)).isDirectory())
  await restarted.cleanup('session', '', 0)
  await removed(saved.dir)

  const damaged = await restarted.begin()
  await restarted.add('broken', { id: damaged.id, workDir: damaged.dir })
  await writeFile(join(damaged.dir, '.vlens-owner'), '')
  await age(damaged.dir)
  await restarted.cleanup('broken', '', 1)
  assert.ok((await stat(damaged.dir)).isDirectory(), '损坏的标记不能回退为旧记录')
  const legacy = { id: 'vlens-' + randomUUID() }
  legacy.workDir = join(work, legacy.id)
  await mkdir(legacy.workDir)
  await restarted.add('old', legacy)
  const oldLease = await restarted.acquire('old', legacy.id)
  assert.ok(oldLease)
  oldLease.release()
  await restarted.cleanup('old', '', 0)
  await removed(legacy.workDir)
  console.log('PASS storage: separate homes, copied records, restart, orphan ownership and legacy evidence')
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}

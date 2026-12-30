import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { jpeg } from './artwork.mjs'

const temp = await mkdtemp(join(tmpdir(), 'lens-receipts-'))
Object.assign(process.env, { DSH_HOME: join(temp, 'home'), VLENS_WORK_DIR: join(temp, 'work'), VLENS_NO_AUTOPRUNE: '1' })
after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }))
const { createDownloader } = await import('../lib/downloads.mjs')
const { createRecovery } = await import('../lib/recovery.mjs')
const { cancelJob, getJob, startJob } = await import('../lib/jobs.mjs')
const { createDownloadPlan } = await import('../lib/download-plan.mjs')
const { makeOrigin } = await import('../lib/origin.mjs')
const url = 'https://cdn.invalid/clip.mp4?secret=not-for-history'
const video = { id: 'v', height: 720, url }
const cover = { id: 'cover', label: '封面', url: 'https://cdn.invalid/cover' }
const noteId = 'abcdef0123456789abcdef01'

async function fixture(t) {
  const dir = await mkdtemp(join(temp, 'case-'))
  const root = await mkdtemp(join(dir, 'files-'))
  // Read a new manager without scan results: the transfer itself must have
  // persisted the receipt, even if the file vanished before the first listing.
  const list = async (sources = false) => (await createRecovery(dir).list({ root, items: [], sources })).items
  t.mock.method(globalThis, 'fetch', async src => {
    const path = new URL(src).pathname
    if (path === '/broken') return new Response(null, { status: 403 })
    return new Response(path === '/clip.mp4' ? 'test video' : jpeg)
  })
  const { receipts } = createRecovery(dir)
  const download = createDownloader({ receipts, loadConfig: async () => ({ downloadDir: root }),
    defaultReferer: () => '', findFfmpeg: async () => 'fixture-ffmpeg',
    run: async (_, args) => { await writeFile(args.at(-1), 'test stream'); return { code: 0 } },
    ytdlpRuntime: async () => { throw new Error('offline') },
  })
  return { root, dir, list, receipts, send: (info, args = {}) => download({ url, info, args }).then(finish) }
}

async function finish({ id }) {
  const live = getJob(id), deadline = Date.now() + 20000
  while (live.status === 'running' && Date.now() < deadline) await delay(10)
  assert.notEqual(live.status, 'running')
  return live
}

test('直链：首次打开历史之前移除文件，重启后仍有不含直链、标题或摘要的下载记录', async t => {
  const { dir, send, list } = await fixture(t)
  const job = await send({ source: 'stream', title: 'not-for-history', qualities: [video] }, { streamUrl: url })
  assert.equal(job.status, 'done', job.error)
  await unlink(job.items[0].file)
  const rows = await list()
  assert.equal(rows.length, 1)
  assert.ok(rows[0].downloadOnly && rows[0].downloadId && rows[0].missing)
  assert.equal(rows[0].path, job.items[0].file)
  assert.deepEqual(await list(true), [])
  const store = join(dir, 'records-v1')
  const [entry] = await readdir(store)
  assert.doesNotMatch(await readFile(join(store, entry), 'utf8'), /not-for-history|cdn\.invalid|sha256|secret=/)
})

test('浏览器：子目录中的视频、图片、封面和头像分别入库，不含失败项或 meta.json', async t => {
  const { send, list } = await fixture(t)
  const images = [{ id: 'i', label: '1', url: 'https://cdn.invalid/pic' },
    { id: 'bad', label: '2', url: 'https://cdn.invalid/broken' }]
  const job = await send({ source: 'browser', videos: [video], images, covers: [cover], up: { face: cover.url, name: 'test' } },
    { pick: { videoId: 'v', imageIds: ['i', 'bad'], cover: true, avatar: true } })
  assert.ok(job.partial)
  const done = job.items.filter(item => item.status === 'done')
  assert.deepEqual(done.map(i => i.kind), ['video', 'image', 'cover', 'avatar'])
  const rows = await list()
  assert.deepEqual(rows.map(i => i.path).sort(), done.map(i => i.file).sort())
  assert.ok(rows.every(i => i.downloadOnly && !i.missing && !i.recordId))
})

test('原生图集：文件名只生成待确认的线索，不能充当可重取的可信来源', async t => {
  const { send, list } = await fixture(t)
  const images = [1, 2].map(n => ({ id: `i${n}`, label: `图 ${n}`, url: `https://cdn.invalid/${n}` }))
  const job = await send({ source: 'xhs', noteId, title: 'album', images })
  assert.equal(job.status, 'done', job.error)
  await unlink(job.items[0].file)
  const rows = await list()
  assert.equal(rows.length, 2)
  assert.equal(rows.filter(i => i.missing).length, 1)
  assert.ok(rows.every(i => i.downloadOnly && !i.recordId && i.legacyUrl === 'https://www.xiaohongshu.com/explore/' + noteId))
  assert.deepEqual(await list(true), [])
})

test('yt-dlp：视频失败不影响独立封面入库；全失败不产生记录', async t => {
  const { send, list } = await fixture(t)
  const info = { source: 'ytdlp', videos: [video], covers: [cover] }
  const failed = await send(info)
  assert.equal(failed.status, 'error')
  assert.deepEqual(await list(), [])
  const job = await send(info, { cover: true })
  assert.ok(job.partial)
  assert.deepEqual((await list()).map(row => row.path), [job.items[1].file])
})

test('取消或抛错后：只为已落盘的成功项写一份元数据，保留部分成功语义', async t => {
  const { root, receipts, list } = await fixture(t)
  const info = { source: 'xhs', noteId, videos: [video] }
  const plan = createDownloadPlan(info)
  const item = { kind: 'video', status: 'done', file: join(root, 'committed.mp4') }
  assert.ok(makeOrigin({ url, info, plan, item }))
  const job = await finish(startJob('cancel', root, null, async ({ job }) => {
    await writeFile(item.file, 'committed')
    job.items.push(item, { ...item }, { kind: 'image', status: 'working', file: join(root, 'unfinished.jpg') })
    cancelJob(job.id)
    throw new Error('canceled')
  }, receipts({ url, info, plan, root })))
  assert.equal(job.status, 'canceled')
  assert.ok(job.partial)
  const rows = await list()
  assert.equal(rows.length, 1)
  assert.ok(rows[0].downloadOnly && !rows[0].recordId && !rows[0].missing)
  assert.equal(rows[0].path, item.file)
  assert.deepEqual(await list(true), [])
})

test('可信来源按成品去重，同单附图另记；来源记录不生成文件名线索', async t => {
  const { root, receipts, list } = await fixture(t)
  const info = { source: 'xhs', noteId, videos: [video], covers: [cover] }
  const plan = createDownloadPlan(info, { cover: true })
  const clip = { kind: 'video', status: 'done', file: join(root, `[${noteId}].mp4`) }
  const picture = { kind: 'cover', status: 'done', file: join(root, 'cover.jpg') }
  await writeFile(clip.file, 'video'); await writeFile(picture.file, jpeg)
  await receipts({ url, info, plan, root })({ items: [clip, { ...clip }, picture] }, new AbortController().signal)
  const rows = await list()
  assert.equal(rows.length, 2)
  const sources = await list(true)
  assert.equal(sources.length, 1)
  assert.ok(sources[0].recordId && !sources[0].legacyUrl && sources[0].path === clip.file)
  assert.ok(rows.find(row => row.path === picture.file).downloadOnly)
})

test('重取时原记录已删除：不复活来源，按原下载根目录归档且释放一次', async t => {
  const { root, receipts, list } = await fixture(t)
  const target = await mkdtemp(join(root, 'recovered-'))
  const info = { source: 'xhs', noteId, videos: [video] }
  const plan = createDownloadPlan(info)
  const item = { kind: 'video', status: 'done', file: join(target, 'redownload.mp4') }
  await writeFile(item.file, 'video')
  const origin = makeOrigin({ url, info, plan, item })
  let releases = 0
  const recovery = { root, entry: { id: '00000000-0000-4000-8000-000000000000', origin }, release: () => releases++ }
  await receipts({ url, info, plan, root: target, recovery })({ items: [item] }, new AbortController().signal)
  assert.equal(releases, 1)
  assert.match(item.note, /来源记录未写入/)
  const rows = await list()
  assert.equal(rows.length, 1)
  assert.ok(rows[0].downloadOnly && !rows[0].missing && rows[0].path === item.file)
  assert.deepEqual(await list(true), [])
})

test('记录目录不可用：不能把成品判为失败或丢失原有备注', async t => {
  const { root, dir } = await fixture(t)
  const unavailable = join(dir, 'not-a-directory')
  await writeFile(unavailable, 'blocked')
  const info = { source: 'xhs', noteId, videos: [video] }
  const plan = createDownloadPlan(info)
  const receipt = createRecovery(unavailable).receipts({ url, info, plan, root })
  const job = await finish(startJob('saved', root, null, async ({ addItem }) => {
    const item = addItem('video', 'clip')
    item.file = join(root, 'saved.mp4')
    await writeFile(item.file, 'video')
    item.status = 'done'; item.note = '原备注'
  }, receipt))
  assert.equal(job.status, 'done')
  assert.equal(job.partial, false)
  assert.equal(await readFile(job.items[0].file, 'utf8'), 'video')
  assert.match(job.items[0].note, /^原备注.*来源记录未写入.*下载记录未写入/)
})

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, after } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'vlens-queue-'))
process.env.DSH_HOME = join(root, 'home')
process.env.VLENS_WORK_DIR = join(root, 'work')
process.env.VLENS_NO_AUTOPRUNE = '1'
const { getJob, createJob, publicJob, listJobs, cancelJob, cancelAllJobs, settleJob, failJob } = await import('../lib/jobs.mjs')
const bili = await import('../lib/engines/bili.mjs')
const { startDouyinDownload } = await import('../lib/engines/douyin.mjs')
const { startXhsDownload, extractVideos } = await import('../lib/engines/xhs.mjs')
const originalFetch = globalThis.fetch
after(async () => {
  globalThis.fetch = originalFetch
  bili.setCookie('')
  cancelAllJobs()
  await rm(root, { recursive: true, force: true })
})

test('任务只结算一次，返回快照不暴露内部字段，按完成顺序保留最近 50 个结果', t => {
  const long = createJob('long', root, new AbortController())
  const batch = Array.from({ length: 65 }, (_, i) => createJob('j' + i, root))
  assert.equal(listJobs()[0].id, batch.at(-1).id)
  for (const job of batch) settleJob(job)
  assert.equal(listJobs().length, 51)
  assert.equal(getJob(batch[0].id), undefined)
  assert.equal(bili.getJob(long.id), long)
  long.items.push({ status: 'done', file: 'example', parts: [{ name: 'a', received: 2, url: 'private' }] }, { status: 'working' })
  let notified = 0
  settleJob(long, () => notified++)
  failJob(long, null, new Error('late failure'), () => notified++)
  assert.equal(notified, 1)
  assert.equal(long.status, 'done')
  assert.equal(long.partial, true)
  assert.equal(long.items[1].status, 'error')
  assert.equal(listJobs().length, 50)
  const snapshot = publicJob(getJob(long.id))
  assert.ok(!('controller' in snapshot) && !('url' in snapshot.items[0].parts[0]))
  snapshot.items[0].parts[0].received = 0
  assert.equal(long.items[0].parts[0].received, 2)
  t.mock.method(Date, 'now', () => long.endedAt + 86_400_001)
  assert.equal(listJobs().length, 0)
})

test('取消优先于成功；重复取消不抛错，不抹掉已保存项目', () => {
  const controller = new AbortController()
  const job = createJob('cancel', root, controller)
  job.items.push({ status: 'done', file: 'ok.mp4' }, { status: 'muxing' })
  const other = createJob('dispose', root, new AbortController())
  assert.equal(cancelJob(job.id), true)
  cancelAllJobs()
  assert.equal(other.controller.signal.aborted, true)
  failJob(other, other.controller.signal, new Error('late failure'))
  settleJob(job)
  assert.equal(cancelJob(job.id), true)
  assert.equal(job.status, 'canceled')
  assert.equal(other.status, 'canceled')
  assert.deepEqual(job.items.map(i => i.status), ['done', 'error'])
  assert.equal(job.items[0].file, 'ok.mp4')
  assert.equal(job.items[1].error, '已取消')
})

const image = Buffer.from([255, 216, 255, 217])
const artwork = {
  title: '作品', bvid: 'BVoffline', noteId: 'note', awemeId: 'douyin',
  covers: [{ id: 'cover', label: '封面', url: 'https://cdn.invalid/cover' }],
  up: { name: '作者', face: 'https://cdn.invalid/avatar' },
}
async function transfer(start, info, pick, outDir, onChange = () => {}) {
  const result = Promise.withResolvers()
  const { id } = await start({ pick, outDir }, {
    info,
    onUpdate(job) {
      if (job.status !== 'running') result.resolve(job)
      else onChange(job)
    },
  })
  const timer = setTimeout(() => result.reject(new Error('timeout')), 8000)
  const finished = await result.promise.finally(() => clearTimeout(timer))
  assert.equal(finished.id, id)
  return finished
}

for (const start of [bili.startDownload, startDouyinDownload, startXhsDownload]) {
  test(`${start.name}: 中止图片后无人续传或覆写，迟到响应也无效`, async () => {
    const dir = await mkdtemp(join(root, 'cancel-'))
    const target = join(dir, '作者_头像.jpg')
    await writeFile(target, 'previous')
    for (const cover of [true, false]) {
      let id, observed
      let calls = 0
      globalThis.fetch = async (_, { signal }) => {
        calls++
        cancelJob(id)
        observed = signal?.aborted
        return new Response(image) // 模拟不配合取消、迟到的成功响应
      }
      const snapshot = await transfer(start, artwork, { avatar: true, cover }, dir, j => { id = j.id })
      assert.equal(observed, true)
      assert.equal(snapshot.status, 'canceled')
      assert.equal(calls, 1)
      assert.deepEqual(snapshot.items.map(i => i.status), ['error'])
      assert.equal(snapshot.items[0].error, '已取消')
      assert.deepEqual(await readdir(dir), ['作者_头像.jpg'])
      assert.equal(await readFile(target, 'utf8'), 'previous')
    }
  })
}

test('B 站：第三方图片和媒体均不含登录凭证，部分失败可见，分片长度准确', async () => {
  bili.setCookie('fixture=offline')
  const sent = []
  globalThis.fetch = async (url, { headers }) => {
    sent.push(new Headers(headers).has('cookie'))
    if (url.endsWith('avatar')) return new Response('', { status: 503 })
    return new Response(url.endsWith('video') ? 'media' : image)
  }
  const videos = [{ id: 'v', url: 'https://foreign.invalid/video', label: '1080P' }]
  const job = await transfer(bili.startDownload, { ...artwork, videos }, { videoId: 'v', avatar: true, cover: true }, root)
  assert.deepEqual(sent, [false, false, false])
  assert.equal(job.status, 'done')
  assert.equal(job.partial, true)
  assert.deepEqual(job.items.map(i => i.status), ['done', 'done', 'error'])
  assert.equal(job.items[1].parts[0].received, image.length)
  assert.equal(job.items[1].parts[0].total, image.length)
  assert.deepEqual(await readFile(job.items[1].file), image)
  assert.equal(await readFile(job.items[0].file, 'utf8'), 'media')
})

test('失效 B 站音轨不得降级；笔记原画不得拿转码档冒充', async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; return new Response('wrong track') }
  const audios = [{ id: 123, url: 'https://cdn.invalid/audio', backups: [] }]
  const audio = await transfer(bili.startDownload, { ...artwork, audios }, { audio: true, audioId: 999 }, root)
  assert.equal(calls, 0)
  assert.equal(audio.status, 'error')
  assert.match(audio.error, /音轨/)
  const [original] = extractVideos({ video: {
    consumer: { originVideoKey: 'key' },
    media: { stream: { h264: [{ masterUrl: 'https://cdn.invalid/transcode', height: 720 }] } },
  } })
  assert.deepEqual(original.backups, [])
})

test('外部标识、标题和图片标签不能跳出目标目录；错误不返回含签名直链', async () => {
  const dir = await mkdtemp(join(root, 'scope-'))
  const images = [
    { id: 'a', label: '../图', url: 'https://cdn.invalid/a' },
    { id: 'b', label: '拒绝', url: 'https://cdn.invalid/b' },
  ]
  globalThis.fetch = async url => {
    if (url.endsWith('b')) throw new Error('failed: https://cdn.invalid/path?token=private-value\nCookie: secret-value')
    return new Response(image)
  }
  const job = await transfer(startXhsDownload, { title: '../标题', noteId: '../../../foo', images }, { imageIds: ['a', 'b'] }, dir)
  assert.equal(job.partial, true)
  assert.equal(dirname(job.items[0].file), dir)
  assert.doesNotMatch(JSON.stringify(job), /private-value|secret-value/)
  assert.equal((await readdir(dir)).length, 1)
})

test('同名附件并发：旧任务后失败不会移除新任务的成品', async () => {
  const dir = await mkdtemp(join(root, 'concurrent-'))
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  globalThis.fetch = () => { started.resolve(); return pending.promise }
  const first = transfer(bili.startDownload, artwork, { cover: true }, dir)
  await started.promise
  globalThis.fetch = async () => new Response(image)
  const next = await transfer(bili.startDownload, artwork, { cover: true }, dir)
  pending.resolve(new Response('', { status: 404 }))
  assert.equal((await first).status, 'error')
  assert.equal(next.status, 'done')
  assert.deepEqual(await readFile(next.items[0].file), image)
  assert.equal((await readdir(dir)).length, 1)
})

test('本机 ffmpeg 实测：双流合并 + 指定音轨额外 MP3，成品就绪后再结算', async t => {
  const opts = { windowsHide: true, timeout: 8000 }
  for (const binary of ['ffmpeg', 'ffprobe']) {
    if (spawnSync(binary, ['-version'], opts).status !== 0) return t.skip(`未安装 ${binary}`)
  }
  const dir = await mkdtemp(join(root, 'dash-'))
  const video = join(root, 'fixture.mp4')
  const audio = join(root, 'fixture.m4a')
  for (const [source, codec, path] of [
    ['color=c=blue:s=64x64:d=0.5', 'mpeg4', video],
    ['sine=frequency=330:duration=0.5', 'aac', audio],
  ]) execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', source, '-c', codec, path], opts)
  const videos = [{ id: 'v', url: 'https://cdn.invalid/video' }]
  const audios = [{ id: 7, url: 'https://cdn.invalid/wrong' }, { id: 8, url: 'https://cdn.invalid/audio' }]
  const urls = []
  globalThis.fetch = async url => {
    urls.push(url)
    return new Response(await readFile(url.endsWith('video') ? video : audio))
  }
  const completed = await transfer(bili.startDownload, { ...artwork, videos, audios }, { videoId: 'v', audioId: '8', audioMp3: true }, dir)
  assert.equal(completed.status, 'done', completed.error)
  assert.deepEqual(urls, [videos[0].url, audios[1].url])
  assert.deepEqual(completed.items.map(i => i.kind), ['video', 'audio'])
  assert.equal((await readdir(dir)).length, 2)
  const codecs = completed.items.map(({ file }) => JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'json', file,
  ], opts)).streams.map(({ codec_name }) => codec_name))
  assert.deepEqual(codecs, [['mpeg4', 'aac'], ['mp3']])
})

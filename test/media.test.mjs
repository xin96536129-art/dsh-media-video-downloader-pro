import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { fmtTime, planFrames, mediaInput, seekFrames } from '../lib/media.mjs'

const cfg = { minFrames: 6, maxFrames: 120 }
assert.equal(fmtTime(61.025), '01:01.025')
assert.equal(fmtTime(59.9999), '01:00')
assert.deepEqual(planFrames(50, cfg, { intervalSec: 60 }).times, [25])
assert.deepEqual(planFrames(100, cfg, { startSec: 10, endSec: 12, maxFrames: 2 }).times, [10.5, 11.5])
assert.deepEqual(planFrames(0, cfg, { startSec: 2 }).times, [2])
assert.equal(planFrames(0.8, cfg).times.length, 6)
assert.equal(planFrames(10000, cfg, { intervalSec: 0.1 }).times.length, 120)
for (const bad of [{ maxFrames: 0 }, { maxFrames: 121 }, { startSec: 12 }, { endSec: -1 }, { intervalSec: NaN }]) {
  assert.throws(() => planFrames(10, cfg, bad))
}
await assert.rejects(mediaInput('file:///local', '', {}), /http/)
await assert.rejects(mediaInput('https://media.invalid/v', 'https://test.invalid/\r\nX: a', {}), /Referer/)

const root = await mkdtemp(join(tmpdir(), 'vlens-media-'))
const work = join(root, 'work'), downloads = join(root, '输出 目录'), state = join(root, 'video-lens')
Object.assign(process.env, { DSH_HOME: root, VLENS_WORK_DIR: work, VLENS_NO_AUTOPRUNE: '1', NO_PROXY: '*', no_proxy: '*' })
const server = createServer()
try {
  const outDir = join(root, 'seek')
  await mkdir(outDir)
  const seeks = []
  const run = async (_ff, args, timeout) => {
    const t = Number(args[args.indexOf('-ss') + 1])
    seeks.push([t, timeout])
    const direct = timeout === 90000
    await writeFile(args.at(-1), direct && t === 3 ? '' : 'frame')
    return { code: direct && t === 2 ? 1 : 0 }
  }
  const options = { ff: 'fixture', run, times: [1, 2, 3], quality: 3, outDir }
  const primary = await seekFrames({ ...options, mode: 'seek', source: 'https://video.invalid/test' })
  assert.deepEqual(primary.times, [1])
  assert.deepEqual(primary.failed, [2, 3])
  assert.deepEqual(await readdir(outDir), ['f00001.jpg'])
  const fallback = await seekFrames({ ...options, mode: 'proxy', source: 'local.mp4' })
  assert.deepEqual(fallback.times, options.times)
  assert.deepEqual(seeks, [[1, 90000], [2, 90000], [3, 90000], [2, 60000], [3, 60000]])
  console.log('PASS failed or empty frames are never reused by the fallback')
  const cookiesFile = join(root, 'dummy-jar')
  await writeFile(cookiesFile, 'video.invalid\tFALSE\t/v\tTRUE\t0\ttest\tfixture\n')
  const cookieArgs = async url => (await mediaInput(url, '', { cookiesFile })).includes('-cookies')
  assert.equal(await cookieArgs('https://video.invalid/v/file'), true)
  for (const url of ['http://video.invalid/v', 'https://audio.invalid/v', 'https://video.invalid/voice', 'https://cdn.video.invalid/v']) {
    assert.equal(await cookieArgs(url), false)
  }
  console.log('PASS frame planning, time labels, direct source and header isolation')
  if (['ffmpeg', 'ffprobe'].some(cmd => spawnSync(cmd, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')) {
    console.log('SKIP real media: requires FFmpeg and ffprobe')
  } else {
    await mkdir(state)
    await writeFile(join(state, 'config.json'), JSON.stringify({ downloadDir: downloads, sheetCanvas: 320, workTtlHours: 0 }))
    const input = join(root, 'portrait.mp4')
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x160:rate=12:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'mpeg4', '-c:a', 'aac', '-movflags', '+faststart', input])
    const clip = await readFile(input)
    server.on('request', (req, res) => {
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '')
      const first = Number(range?.[1]) || 0
      const end = range?.[2] ? Math.min(clip.length, Number(range[2]) + 1) : clip.length
      if (first >= end) return res.writeHead(416).end()
      if (range) res.setHeader('Content-Range', `bytes ${first}-${end - 1}/${clip.length}`)
      res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - first })
      res.end(clip.subarray(first, end))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    const streamUrl = origin + '/portrait.mp4?temp=NOT_FOR_MODEL'
    const { apply } = await import('../lib/index.js')
    const runtime = await import('../lib/runtime.mjs')
    const previous = runtime.findFfprobe()
    assert.equal(runtime.findFfprobe(), previous)
    await runtime.persistSettings({ ffmpegPath: await runtime.findFfmpeg() })
    const refreshed = runtime.findFfprobe()
    assert.notEqual(refreshed, previous, 'settings invalidate cached ffprobe discovery')
    assert.ok(await previous && await refreshed)
    assert.equal(runtime.findFfprobe(), refreshed, 'late completion cannot refill a stale cache')
    let def, handler
    apply({ effect: fn => fn(), tools: { register: d => { def = d } }, get: key => key === 'webServer' && { register: d => { handler = d.handler } } })
    const exec = (action, args = {}, id = 'A') => def.execute({ action, ...args }, { agent: { session: { id } } })
    const direct = { streamUrl, referer: origin + '/' }
    const probe = await exec('probe', direct)
    assert.ok(probe.ok, probe.message)
    assert.equal(JSON.parse(probe.qualityJson)[0].height, 96)
    assert.match(def.output.render({}, probe)[0].text, /variantId=stream/)
    assert.ok(!JSON.stringify(probe).includes('NOT_FOR_MODEL'))
    const window = { ...direct, startSec: 0.25, endSec: 1.75, maxFrames: 1 }
    const [a, b] = await Promise.all([exec('understand', window), exec('understand', { ...window, maxFrames: 2 })])
    for (const result of [a, b]) {
      assert.ok(result.ok, result.message)
      assert.ok((await stat(result.sheetPaths)).size > 0)
      assert.ok((await exec('list')).message.includes(result.videoId))
    }
    assert.notEqual(a.videoId, b.videoId)
    assert.match(b.timeline, /00:00\.625 \/ 00:01\.375/)
    assert.doesNotMatch(await readFile(join(state, 'state-A.json'), 'utf8'), /NOT_FOR_MODEL/)
    assert.equal((await exec('zoom', { videoId: b.videoId }, 'B')).ok, false)
    const zoom = await exec('zoom', { videoId: b.videoId, sheetIndex: 1, cellIndex: 2 })
    assert.ok(zoom.ok, zoom.message)
    assert.ok((await stat(zoom.imagePath)).size > 0)
    assert.equal((await exec('zoom', { videoId: b.videoId, cellIndex: 0 })).ok, false)
    assert.equal((await exec('download', { ...direct, variantId: 'wrong' })).ok, false)
    async function finish(jobId, status = 'done') {
      const deadline = Date.now() + 20000
      let r
      do {
        r = await exec('status', { jobId })
        assert.ok(r.ok, r.message)
        if (r.status !== 'running') break
        await wait(50)
      } while (Date.now() < deadline)
      assert.equal(r.status, status, r.message)
      return r
    }
    const first = await exec('download', { ...direct, audioUrl: origin + '/audio.mp4' })
    assert.equal(first.status, 'running', first.message)
    assert.equal((await exec('cancel', { jobId: first.jobId }, 'B')).ok, false)
    assert.equal((await exec('status', { jobId: first.jobId }, 'B')).ok, false)
    const saved = await finish(first.jobId)
    const streams = file => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim().split(/\r?\n/)
    assert.deepEqual(streams(saved.filePath), ['video', 'audio'])
    const next = await exec('download', direct)
    assert.notEqual((await finish(next.jobId)).filePath, saved.filePath)
    const pending = await exec('download', direct)
    assert.ok((await exec('cancel', { jobId: pending.jobId })).ok)
    await finish(pending.jobId, 'canceled')
    assert.equal((await readdir(downloads)).length, 2)
    await exec('cleanup', { videoId: a.videoId })
    assert.deepEqual(await readdir(work), [a.videoId])
    await exec('cleanup')
    assert.deepEqual(await readdir(work), [])
    assert.deepEqual(streams(saved.filePath), ['video', 'audio'])
    console.log('PASS real FFmpeg: portrait → parallel windows → sheets → zoom → mux → status/cancel → session cleanup')

    // Optional local yt-dlp exercise. No website, real account, or external profile needed.
    if (process.env.VLENS_TEST_YTDLP === '1') {
      const post = async (path, body) => {
        let result
        await handler({ method: 'POST', url: '/api/video-lens/' + path, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
          { setHeader() {}, end(data) { result = JSON.parse(data) } },
          { principal: { kind: 'owner' }, signal: new AbortController().signal })
        return result
      }
      const url = origin + '/portrait.mp4'
      const r = await post('probe', { url })
      assert.ok(r.ok && r.source === 'ytdlp', r.message || r.source)
      assert.ok(r.info.ref && !r.info.assets.videos[0].url)
      const pick = { videoId: r.info.assets.videos[0].id }
      const bad = await post('download', { url, info: r.info, pick: { videoId: 'expired' } })
      assert.equal(bad.ok, false)
      const sent = await post('download', { url, info: { ...r.info, source: 'browser', videos: [] }, pick })
      assert.ok(sent.ok, sent.message)
      const { getJob } = await import('../lib/jobs.mjs')
      const job = getJob(sent.job.id)
      assert.equal(job.status, 'running')
      const newDir = join(root, 'switched')
      assert.ok((await post('settings', { downloadDir: newDir })).ok)
      const deadline = Date.now() + 20000
      while (job.status === 'running' && Date.now() < deadline) await wait(50)
      if (job.status === 'running') job.controller.abort()
      assert.equal(job.status, 'done', job.error)
      assert.deepEqual(streams(job.items[0].file), ['video', 'audio'])
      assert.equal(job.dir, downloads)
      assert.equal(dirname(job.items[0].file), downloads)
      assert.deepEqual(await post('history', {}), { ok: true, items: [], downloadDir: newDir })
      console.log('PASS local HTTP sidebar → real yt-dlp probe → cached exact selection → validated file')
      console.log('PASS folder switch during transfer: old destination kept, history follows new selection')
      const mirror = join(state, 'cookies.txt')
      await writeFile(mirror, 'newly imported fixture')
      const proxy = new URL(origin)
      proxy.username = 'fixture'
      proxy.password = 'temporary'
      proxy.search = 'local=only'
      assert.ok((await post('settings', { proxy: proxy.href })).ok)
      const environment = await post('state', {})
      assert.ok(environment.ok && environment.ytdlp.ready && environment.ffmpeg.ready)
      assert.deepEqual(environment.proxy, { source: 'manual', url: origin, alive: true })
      assert.equal(environment.cookies, 'none')
      assert.equal(await readFile(mirror, 'utf8'), 'newly imported fixture', 'status checks must not change the cookie mirror')
      console.log('PASS read-only state: binaries ready; Cookie mirror untouched')
    }
  }
} finally {
  server.closeAllConnections()
  server.close()
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}

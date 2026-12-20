import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'

const root = await mkdtemp(join(tmpdir(), 'vlens-plan-'))
Object.assign(process.env, { DSH_HOME: root, VLENS_WORK_DIR: join(root, 'work'), VLENS_NO_AUTOPRUNE: '1' })
after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
const { createDownloadPlan: select, bindFfmpeg } = await import('../lib/download-plan.mjs')
const { createDownloader } = await import('../lib/downloads.mjs')
const { decorate } = await import('../lib/engines/acquire.mjs')
const { describeProbe, probeCache } = await import('../lib/protocol.mjs')
const { listJobs, cancelJob } = await import('../lib/jobs.mjs')
const { createTool } = await import('../lib/tool.mjs')
const { createMediaAccess } = await import('../lib/media-access.mjs')

const url = 'https://media.invalid/watch'
const cover = { id: 'art', url: url + '/cover', label: 'art' }
const jpeg = Buffer.from([255, 216, 255, 217])
const clip = { id: 'v', qn: 64, label: 'HD', height: 720, url: url + '/video' }
const sound = { id: '0', url: url + '/selected', label: 'AAC' }
function submit(overrides = {}) {
  const download = createDownloader({ loadConfig: async () => ({ downloadDir: join(root, 'downloads') }),
    defaultReferer: () => '', findFfmpeg: async () => '', ...overrides })
  return (info, args, signal) => download({ info, url, args, signal })
}
async function finish(start, expected = 'done') {
  const sent = await start
  assert.equal(sent.status, 'running')
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const job = listJobs().find(j => j.id === sent.id)
    if (job.status !== 'running') {
      assert.equal(job.status, expected, job.error)
      return job
    }
    await wait(10)
  }
  cancelJob(sent.id)
  assert.fail('transfer did not settle')
}

test('a plan snapshots only selected tracks, alternate CDNs and pictures, not the extractor or client plan', () => {
  const v = { ...clip, backups: [url + '/backup'], private: 'not-for-transfer' }
  const a = { ...sound, backups: [url + '/alternate'] }, image = { ...cover }
  const info = { source: 'bilibili', assets: { videos: [{ id: 'unused' }, v], audios: [a], covers: [image] } }
  const pick = { videoId: 'v', audioId: 0, coverIds: ['art'], url: 'not-for-transfer' }
  const plan = select(info, { pick, plan: { video: { url: 'not-for-transfer' } } })
  for (const part of [plan, plan.video, plan.video.backups, plan.audio, plan.audio.backups, plan.artwork,
    plan.artwork.covers, plan.artwork.covers[0], plan.artwork.images]) assert.ok(Object.isFrozen(part))
  v.url = a.url = image.url = 'changed'; v.backups.length = 0; a.backups.push('changed'); pick.coverIds.pop()
  assert.doesNotMatch(JSON.stringify(plan), /unused|not-for-transfer|changed/)
  assert.equal(plan.video.url, clip.url)
  assert.equal(plan.audio.url, sound.url)
  assert.deepEqual(plan.video.backups, [url + '/backup'])
  assert.deepEqual(plan.audio.backups, [url + '/alternate'])
  assert.deepEqual(plan.artwork.covers, [cover])
})

test('transfer never consults mutable candidates again after an asynchronous boundary', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async target => {
    requests.push(String(target))
    return requests.length === 1 ? new Response(null, { status: 503 }) : new Response('chosen')
  })
  const track = { ...clip, backups: [url + '/fallback'] }
  const info = { source: 'douyin', awemeId: 'chosen', title: 'item', assets: { videos: [track] },
    get videos() { throw new Error('engine revisited raw candidates') } }
  const started = submit()(info, { pick: { videoId: 'v' } })
  track.backups.pop(); track.url = 'changed'; info.assets.videos = []; info.title = 'late change'
  const job = await finish(started)
  assert.deepEqual(requests, [clip.url, url + '/fallback'])
  assert.equal(job.title, 'item')
  assert.equal(await readFile(job.items[0].file, 'utf8'), 'chosen')
  assert.doesNotMatch(JSON.stringify(job), /media\.invalid|backups|credentials/)
})

test('Bilibili legacy quality cap picks 64 for 79 once; audio ID zero and no-FFmpeg split reach disk', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async target => { requests.push(String(target)); return new Response(new URL(target).pathname) })
  const info = decorate({ bvid: 'split', videos: [{ ...clip, id: '80', qn: 80, url: url + '/higher' }, clip],
    audios: [{ id: 'first', url: url + '/first' }, sound] }, 'bilibili')
  const job = await finish(submit()(info, { pick: { videoQn: 79, audioId: 0 } }))
  assert.deepEqual(requests, [clip.url, sound.url])
  assert.equal(job.partial, false)
  assert.deepEqual(await Promise.all(job.items.map(i => readFile(i.file, 'utf8'))), ['/watch/video', '/watch/selected'])
  assert.match(job.items[0].file, /\.video\.mp4$/)
  assert.match(job.items[1].file, /\.audio\.m4a$/)
  assert.throws(() => select(info, { pick: { videoId: 'gone', videoQn: 79 } }), /画质/)
  await assert.rejects(submit()(info, { mode: 'audio' }), /MP3/)
  assert.equal(requests.length, 2)
})

test('tool preview, panel and job agree about silent video; audio selection never silently downgrades', () => {
  const info = decorate({ videos: [clip] }, 'bilibili')
  const preview = probeCache().put(url, info)
  assert.equal(preview.assets.videos[0].silent, true)
  assert.equal(preview.assets.videos[0].merge, false)
  assert.equal(JSON.parse(describeProbe({ ...info, qualities: [clip] }).qualityJson)[0].merge, false)
  assert.equal(select(info).video.merge, false)
  for (const args of [{ audioId: 0 }, { mode: 'audio' }, { pick: { audio: true } }]) assert.throws(() => select(info, args), /音轨/)
  const yt = { source: 'ytdlp', videos: [{ ...clip, merge: true }] }
  assert.throws(() => select(yt, { pick: { videoId: 'v', audio: true } }), /另存/)
  assert.throws(() => bindFfmpeg(select(yt), ''), /合并/)
  assert.throws(() => bindFfmpeg(select(yt, { mode: 'audio' }), ''), /MP3/)
  assert.equal(select(yt, { mode: 'audio' }).audioFormat, 'mp3')
  assert.equal(select({ source: 'ytdlp', hasAudio: true }, { mode: 'audio' }).video, null)
  assert.throws(() => select(yt, { mode: 'audio', variantId: 'v' }), /variantId/)
  assert.throws(() => select(yt, { pick: { videoId: 'v' }, variantId: 'bad' }), /混用/)
  assert.throws(() => select(yt, { audioUrl: sound.url }), /直链/)
  const stream = { source: 'stream', qualities: [clip] }
  assert.throws(() => select(stream, { streamUrl: clip.url, audioUrl: 'file:///bad' }), /音频/)
  assert.throws(() => bindFfmpeg(select(stream, { streamUrl: clip.url }), ''), /ffmpeg/)
  assert.equal(select(stream, { streamUrl: clip.url, audioUrl: sound.url }).audio.url, sound.url)
})

for (const source of ['bilibili', 'ytdlp']) {
  test(`${source} video or runtime failure still saves the selected independent cover`, async t => {
    t.mock.method(globalThis, 'fetch', async target => String(target) === cover.url ? new Response(jpeg) : new Response(null, { status: 502 }))
    const info = decorate({ id: source, title: source, videos: [clip], covers: [cover] }, source)
    const send = submit({ ytdlpRuntime: async () => { throw new Error('sensitive path') } })
    const job = await finish(send(info, { cover: true }))
    assert.equal(job.partial, true)
    assert.deepEqual(job.items.map(i => i.status), ['error', 'done'])
    assert.deepEqual(await readFile(job.items[1].file), jpeg)
    assert.doesNotMatch(JSON.stringify(job), /sensitive path/)
  })
}

test('XHS artwork-only request selects exact covers, never fetches a video or needs ffmpeg', async t => {
  const seen = []
  t.mock.method(globalThis, 'fetch', async target => { seen.push(String(target)); return new Response(jpeg) })
  const info = decorate({ videos: [clip], covers: [{ id: 'not-selected', url: url + '/other' }, cover] }, 'xhs')
  const send = submit({ findFfmpeg: () => assert.fail('unexpected discovery') })
  const job = await finish(send(info, { pick: { cover: true, coverIds: ['art'] } }))
  assert.deepEqual(seen, [cover.url])
  assert.equal(job.items.length, 1)
  assert.deepEqual(await readFile(job.items[0].file), jpeg)
})

test('browser id 0 downloads media but not HLS/DASH playlists, including extensionless responses', async t => {
  const seen = []
  t.mock.method(globalThis, 'fetch', async target => {
    const path = new URL(target).pathname
    seen.push(path)
    const type = path.endsWith('playlist') ? 'application/x-mpegURL' : path.endsWith('manifest') ? 'application/dash+xml' : 'video/mp4'
    return new Response('fixture', { headers: { 'Content-Type': type } })
  })
  const send = submit()
  for (const name of ['video.mp4', 'index.m3u8', 'video.mpd', 'playlist', 'manifest']) {
    const info = decorate({ videos: [{ id: '0', qn: 0, url: `${url}/${name}?temp=private` }] }, 'browser')
    const success = name === 'video.mp4'
    const job = await finish(send(info, { pick: { videoQn: 0 } }), success ? 'done' : 'error')
    assert.doesNotMatch(JSON.stringify(job), /temp=private/)
    if (success) assert.equal(await readFile(job.items[0].file, 'utf8'), 'fixture')
    else await assert.rejects(readdir(job.dir), { code: 'ENOENT' })
  }
  assert.deepEqual(seen, ['/watch/video.mp4', '/watch/playlist', '/watch/manifest'])
})

test('revocation during preflight leaves no job and no download directory', async () => {
  const peer = new AbortController(), count = listJobs().length
  const downloadDir = join(root, 'never-created')
  const send = submit({ loadConfig: async () => ({ downloadDir }), ytdlpRuntime: async () => { peer.abort(); throw new Error('late') } })
  await assert.rejects(send({ source: 'ytdlp', videos: [clip] }, {}, peer.signal), { name: 'AbortError' })
  const other = new AbortController()
  const mux = submit({ loadConfig: async () => ({ downloadDir }), findFfmpeg: async () => { other.abort(); return '' } })
  await assert.rejects(mux({ source: 'bilibili', videos: [clip], audios: [sound] }, {}, other.signal), { name: 'AbortError' })
  assert.equal(listJobs().length, count)
  await assert.rejects(readdir(downloadDir), { code: 'ENOENT' })
})

test('tool and panel share a credential revision; configuration changes and disposal stop a pending tool download', async () => {
  for (const change of ['settings', 'dispose']) {
    const access = createMediaAccess(), lifetime = new AbortController()
    let submitted = 0
    const tool = createTool({}, { lifetime: lifetime.signal, revision: access.revision,
      probe: async () => {
        if (change === 'settings') access.invalidate(); else lifetime.abort()
        return { ok: true, info: { source: 'ytdlp', videos: [clip] } }
      }, download: () => { submitted++ } })
    const result = await tool.execute({ action: 'download', url })
    assert.equal(submitted, 0)
    assert.match(result.message, change === 'settings' ? /重新解析/ : /已取消/)
  }
})

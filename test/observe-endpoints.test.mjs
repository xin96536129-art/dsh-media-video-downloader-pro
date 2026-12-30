import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'vlens-endpoints-'))
Object.assign(process.env, { HOME: root, USERPROFILE: root, DSH_HOME: join(root, 'home'), DSH_PROFILE: 'offline',
  VLENS_WORK_DIR: join(root, 'work'), VLENS_NO_AUTOPRUNE: '1' })
delete process.env.VLENS_OBSERVE_INBOX
const nativeFetch = globalThis.fetch
globalThis.fetch = async () => { throw new Error('Offline only') }
after(async () => {
  globalThis.fetch = nativeFetch
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
})
const { apply } = await import('../lib/index.js')

const missing = ['ffmpeg', 'ffprobe'].some(exe => spawnSync(exe, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
const real = (name, fn) => test(name, { skip: missing && 'requires FFmpeg and ffprobe' }, fn)
const ff = (args, input) => execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', ...args],
  { input, windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 })
const canEncodeAvc = !missing && /\blibx264\b/.test(ff(['-encoders']).toString())
const dash = (name, fn) => test(name, { skip: !canEncodeAvc && 'requires FFmpeg with libx264 and ffprobe' }, fn)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const width = 192, height = 108, size = `${width}x${height}`, stride = width * height * 4
const privateTag = randomUUID()

// Check actual retained bytes, not filenames or a successful job status alone.
async function retained() {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  return new Set(await Promise.all(entries.filter(e => e.isFile()).map(async e => hash(await readFile(join(e.parentPath, e.name))))))
}

function media(data, type, method, headers) {
  const etag = `"${hash(data)}"`
  assert.ok(method === 'HEAD' || (method === 'GET' && headers.get('if-match') === etag))
  return new Response(method === 'HEAD' ? null : data, { headers: {
    etag, 'content-type': type, 'content-length': String(data.length),
  } })
}

// Only replace the host services and the HTTP boundary. Production code chooses
// the edition, opens one bounded operation, decodes originals and renders blocks.
function host(t, endpoint) {
  const agent = { id: randomUUID(), options: { provider: 'offline', model: 'eyes' } }
  agent.session = { id: agent.id }
  const jobs = new Map(), saved = new Map(), disposers = [], approvals = []
  let tool, disconnected = false, unexpected
  const services = {
    approval: { request({ agent: owner, toolName, reason }) {
      assert.equal(owner, agent)
      assert.equal(toolName, 'video_observe')
      approvals.push(reason)
      return 'allowed-once'
    } },
    jobs: { start({ owner, run }) {
      assert.equal(owner, agent.id)
      const id = `job-${jobs.size + 1}`
      jobs.set(id, run({ id, updateProgress() {} }).done)
      return id
    } },
    llm: { resolveModelInfo: () => ({ inputModalities: ['text', 'image'] }) },
    attachments: {
      imageLimits: { mediaTypes: ['image/png'], maxImagesPerMessage: 6, maxImageBytes: 1 << 20, maxMessageImageBytes: 6 << 20 },
      saveImages: images => images.map(({ data, mediaType, name }) => {
        assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
        const attachmentId = `sha256:${hash(data)}`
        saved.set(attachmentId, data)
        return { attachmentId, mediaType, name, bytes: data.length, width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
      }),
    },
  }
  t.mock.method(globalThis, 'fetch', async (address, { method = 'GET', headers }) => {
    try {
      assert.ok(!disconnected, 'a read tried to fetch the original again')
      const url = new URL(address), h = new Headers(headers)
      assert.ok(url.protocol === 'https:' && !h.has('cookie') && !h.has('authorization'))
      const response = await endpoint(url, method, h)
      assert.ok(response instanceof Response, 'unexpected endpoint or rendition')
      return response
    } catch (error) { unexpected ??= error; throw error }
  })
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose()
    assert.ifError(unexpected)
  })
  apply({ get: name => services[name], effect(setup) { const stop = setup(); if (stop) disposers.push(stop) },
    tools: { register(def) { if (def.name === 'video_observe') tool = def } } })
  assert.ok(tool)
  async function call(args) {
    const value = await tool.execute(args, { agent, callId: randomUUID(), signal: new AbortController().signal })
    const visible = JSON.stringify([value, approvals])
    assert.ok(!visible.includes(privateTag) && !/bilivideo\.com|xhscdn\.com|w_rid=/.test(visible))
    return value
  }
  async function start(source) {
    const result = await call({ action: 'open', source })
    assert.ok(result.ok, result.code)
    assert.ok(jobs.has(result.jobId) && !result.mediaId && !result.images && !saved.size)
    return result.jobId
  }
  async function ready(source) {
    const jobId = await start(source), job = await jobs.get(jobId)
    assert.equal(job.status, 'completed', job.detail)
    const { mediaId, ready } = JSON.parse(job.result)
    assert.ok(ready && mediaId && !saved.size && !job.result.includes(privateTag))
    disconnected = true
    return { jobId, mediaId }
  }
  async function page(id, view, extra) {
    const args = { action: 'read', id, view, ...extra }, value = await call(args)
    assert.ok(value.ok, value.code)
    const [message, ...parts] = tool.output.render(args, value)
    assert.equal(message.type, 'text')
    const info = JSON.parse(message.text.split('\n')[1])
    assert.equal(info.mediaId, value.mediaId)
    assert.deepEqual(parts, (value.images ?? []).map(attachment => ({ type: 'image', attachment })))
    for (const { label, image } of info.frames ?? []) assert.equal(parts[image - 1].attachment.name, `${label}.png`)
    return { ...info, images: parts.map(p => saved.get(p.attachment.attachmentId)) }
  }
  return { call, start, ready, page, jobs, approvals, saved }
}

// Sequentially decode the delivered PNG, removing only its outside label. An
// attachment with the right name and coordinates but wrong pixels must fail.
const rgba = data => ff(['-i', 'pipe:0', '-map', '0:v:0', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], data)
function pixels(page, i, expected) {
  const { image, labelHeight } = page.frames[i]
  const data = page.images[image - 1]
  assert.equal(data.readUInt32BE(16), width)
  assert.ok(rgba(data).subarray(labelHeight * width * 4).equals(expected), `wrong image at position ${i + 1}`)
}

const bvid = 'BV' + '2'.repeat(10), videoPage = `https://www.bilibili.com/video/${bvid}/`, part2 = videoPage + '?p=2'
const dashUrl = name => `https://fixture.bilivideo.com/upgcxcode/02/01/102/${name}?sig=${privateTag}`
const json = data => Response.json({ code: 0, data })
function failed(job, detail) {
  const timing = job.detail?.match(/ · (?:FETCHING|INSPECTING|VERIFYING|ANALYZING) \d+ ms \/ 任务 \d+ ms$/)?.[0]
  assert.ok(timing, job.detail)
  assert.deepEqual(job, { status: 'failed', detail: detail + timing })
}
function bili(t, { failAudio, videoClaim, audioClaim } = {}) {
  const mux = ['-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1']
  const video = ff(['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=8:d=1`, '-an', '-c:v', 'libx264', '-threads', '1', '-bf', '0', '-g', '4', ...mux])
  // Only zero PCM samples, in a separate AAC track, not an absent audio stream.
  const audio = ff(['-f', 's16le', '-ar', '48000', '-ac', '1', '-i', 'pipe:0', '-c:a', 'aac', '-b:a', '128k', ...mux], Buffer.alloc(96000))
  const gets = [], cids = []
  const h = host(t, (url, method, headers) => {
    if (url.hostname === 'api.bilibili.com') {
      if (url.pathname === '/x/web-interface/view') return json({ bvid, aid: 1, cid: 101, videos: 3,
        title: '试验记录', owner: { name: '实验室' }, desc: '第二节更正', pubdate: 1700000000,
        pages: [1, 2, 3].map(page => ({ page, cid: 100 + page, duration: page === 2 ? 1 : 9 })) })
      if (url.pathname === '/x/web-interface/nav') return json({ isLogin: false,
        wbi_img: { img_url: 'a'.repeat(32) + '.png', sub_url: 'b'.repeat(32) + '.png' } })
      const cid = Number(url.searchParams.get('cid'))
      cids.push(cid)
      if (url.pathname === '/x/player/wbi/playurl') return json({ cid, timelength: 1000, accept_quality: [16, 32],
        dash: { duration: 1, video: [
          { id: 16, width: 96, height: 54, frameRate: '16', codecid: 7, baseUrl: dashUrl('small') },
          { id: 32, width, height, frameRate: '8', codecid: 7, baseUrl: dashUrl('video'), size: video.length, ...videoClaim },
        ], audio: [
          { id: 30280, codecs: 'mp4a.40.2', role: 'dubbed', bandwidth: 192000, baseUrl: dashUrl('dub') },
          { id: 30232, codecs: 'mp4a.40.2', role: 'original', bandwidth: 128000, baseUrl: dashUrl('audio'), size: audio.length, ...audioClaim },
        ] } })
      if (url.pathname === '/x/player/wbi/v2') return json({ cid, view_points: [{ from: 0.5, to: 1, content: '修订' }],
        subtitle: { subtitles: [{ lan: 'zh', type: 0, ai_type: 0, subtitle_url: '//subtitle.hdslb.com/102' }] } })
    }
    if (url.href === 'https://subtitle.hdslb.com/102') return Response.json({ cid: 102, body: [
      { from: 0, to: 0.5, content: '先填三' }, { from: 0.5, to: 1, content: '改成八' },
    ] })
    if (method === 'GET') gets.push(url.pathname.split('/').at(-1))
    if (url.href === dashUrl('video')) return media(video, 'video/mp4', method, headers)
    if (url.href === dashUrl('audio')) return failAudio && method === 'GET'
      ? new Response(null, { status: 403 }) : media(audio, 'audio/mp4', method, headers)
  })
  return { ...h, gets, cids, video, audio }
}

dash('Bili P2: retain the selected DASH pair and deliver timed pixels, chapters and captions entirely offline', async t => {
  const h = bili(t), { jobId, mediaId } = await h.ready(part2)
  assert.deepEqual(h.cids, [102, 102])
  assert.deepEqual(h.gets, ['video', 'audio'])
  assert.equal(h.approvals.length, 1)
  assert.match(h.approvals[0], /可使用已配置的本站登录/)
  const disk = await retained()
  assert.ok(disk.has(hash(h.video)) && disk.has(hash(h.audio)))
  const at = [0.625, 0.249, 0.625]
  const direct = await h.page(jobId, { at, fields: ['frames', 'captions'] })
  assert.equal(direct.mediaId, mediaId)
  assert.deepEqual(direct.frames.map(f => [f.requested, f.start, f.end, f.image]),
    [[0.625, 0.625, 0.75, 1], [0.249, 0.125, 0.25, 2], [0.625, 0.625, 0.75, 1]])
  assert.deepEqual(direct.text.map(r => r.text), ['改成八', '先填三', '改成八'])
  assert.equal(direct.images.length, 2)
  const raw = rgba(h.video), frame = n => raw.subarray(n * stride, (n + 1) * stride)
  pixels(direct, 0, frame(5))
  pixels(direct, 1, frame(1))
  const crop = await h.page(mediaId, { refs: [direct.frames[0].ref], crop: [0, 0.5, 1, 0.5] })
  assert.equal(crop.version, direct.version)
  assert.deepEqual(crop.frames[0].sourceBox, [0, 54, width, 54])
  pixels(crop, 0, frame(5).subarray(stride / 2))
  const { catalog, text } = await h.page(mediaId, { fields: ['catalog', 'chapters', 'description'] })
  const [item] = catalog.items
  assert.deepEqual([catalog.part, catalog.count, item.audio, item.alignment, item.tracks], [2, 1, 'separate', 'unverified', ['V1', 'A1', 'S1']])
  assert.match(item.quality, /DASH 32.*30232 AAC/)
  assert.deepEqual(text.map(r => r.text), ['第二节更正', '修订'])
  assert.equal((await h.call({ action: 'read', id: mediaId, view: { fields: ['levels'], span: [0, 0.5] } })).code, 'SYNC_UNVERIFIED')
  const hit = await h.page(mediaId, undefined, { action: 'search', scope: ['captions'], query: '成八' })
  const back = await h.page(mediaId, { refs: [hit.text[0].ref], fields: ['frames', 'captions'] })
  assert.deepEqual([back.text[0].kind, back.text[0].text, back.frames[0].start], ['manual', '改成八', 0.5])
  pixels(back, 0, frame(4))
  const first = await h.page(jobId, { span: [0.125, 1], frames: 'all' })
  assert.equal(first.images.length, 6)
  assert.ok(first.cursor)
  const last = await h.page(mediaId, { cursor: first.cursor })
  assert.ok(!last.cursor)
  assert.deepEqual([...first.frames, ...last.frames].map(f => f.start), [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875])
  pixels(last, 0, frame(7))
  assert.ok((await h.call({ action: 'release', id: mediaId })).ok)
  const released = await retained()
  assert.ok(!released.has(hash(h.video)) && !released.has(hash(h.audio)))
})

dash('Bili: ambiguous P or a lost required audio track cannot leave a readable video', async t => {
  const h = bili(t, { failAudio: true })
  assert.equal((await h.call({ action: 'open', source: videoPage })).code, 'SOURCE_MISMATCH')
  assert.equal(h.jobs.size, 0)
  const id = await h.start(part2)
  failed(await h.jobs.get(id), 'SOURCE_RESTRICTED · 音轨传输：HTTP 403，访问受限，请确认访问权限。')
  assert.deepEqual(h.gets, ['video', 'audio'])
  assert.equal((await h.call({ action: 'read', id })).code, 'NOT_FOUND')
  assert.ok(!(await retained()).has(hash(h.video)))
})

// Same dimensions, duration, byte counts and strong validators. Only the
// advertised media properties disagree with the real AVC/8fps/SDR + AAC pair.
for (const [claim, options] of [
  ['60fps', { videoClaim: { frameRate: '60' } }],
  ['HEVC', { videoClaim: { codecid: 12 } }],
  ['HDR', { videoClaim: { is_hdr: true } }],
  ['EAC3', { audioClaim: { codecs: 'ec-3' } }],
]) {
  dash(`Bili: reject a pinned DASH pair falsely advertised as ${claim}`, async t => {
    const h = bili(t, options), id = await h.start(part2)
    const job = await h.jobs.get(id)
    assert.equal(job.status, 'failed')
    assert.match(job.detail, /\bQUALITY_UNVERIFIED\b/)
    assert.equal((await h.call({ action: 'read', id })).code, 'NOT_FOUND')
    const disk = await retained()
    assert.ok(!disk.has(hash(h.video)) && !disk.has(hash(h.audio)))
  })
}

const noteId = 'a'.repeat(24), article = `https://www.xiaohongshu.com/explore/${noteId}`
const body = '第一段：暂定周三。\r\n\r\n' + '核对🧭原始排期。'.repeat(290) + '\n更正：活动已取消。'
const order = [1, 2, 3, 4, 5, 6, 2]
const fileId = n => '1040fixture0000000' + n
const original = n => `https://sns-img-qc.xhscdn.com/${fileId(n)}?sig=${privateTag}`
function album(t, options = {}) {
  const images = new Map(), gets = []
  const note = { noteId, type: 'normal', title: '变更通知', desc: body, imageCount: order.length,
    imageList: order.map((n, index) => ({ index, fileId: fileId(n), width, height, urlOrigin: original(n) })) }
  const h = host(t, async (url, method, headers) => {
    if (url.href === article) {
      const state = { note: { noteDetailMap: { [noteId]: { note } } } }
      return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script>`, { headers: { 'content-type': 'text/html' } })
    }
    const n = order.find(n => url.href === original(n))
    if (!n) return
    if (!images.has(n)) {
      const raw = Buffer.alloc(stride, Buffer.from([n * 35, 150, 60, 255]))
      raw.fill(Buffer.from([n * 35, 20, 220, 255]), stride / 2)
      const png = ff(['-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', size, '-i', 'pipe:0',
        '-frames:v', '1', '-c:v', 'png', '-threads', '1', '-f', 'image2pipe', 'pipe:1'], raw)
      images.set(n, { raw, png })
    }
    if (method === 'GET') {
      gets.push(n)
      if (n === 5 && options.fifth) return options.fifth()
    }
    return media(images.get(n).png, 'image/png', method, headers)
  })
  return { ...h, images, gets, note }
}

real('XHS: a missing fifth slot, a truncated article or mixed media fails before any transfer', async t => {
  const h = album(t), fifth = h.note.imageList[4]
  h.note.imageList[4] = null
  const rejected = await h.call({ action: 'open', source: article })
  assert.equal(rejected.code, 'MISSING_REQUIRED')
  h.note.imageList[4] = fifth
  h.note.descTruncated = true
  assert.equal((await h.call({ action: 'open', source: article })).code, 'MISSING_REQUIRED')
  h.note.descTruncated = false
  h.note.hasVideo = true
  assert.equal((await h.call({ action: 'open', source: article })).code, 'SOURCE_UNSUPPORTED')
  assert.ok(!h.jobs.size && !h.images.size && !h.saved.size)
  assert.match(rejected.message, /(?:item=|第\s*)5\b/)
})

real('XHS: a late failure at slot 5 makes even slot 1 unavailable before and after rollback', async t => {
  const blocked = Promise.withResolvers(), resume = Promise.withResolvers()
  const h = album(t, { fifth: async () => { blocked.resolve(); await resume.promise; return new Response(null, { status: 403 }) } })
  const id = await h.start(article), done = h.jobs.get(id)
  const first = { action: 'read', id, view: { items: [1] } }
  try {
    await Promise.race([blocked.promise, done])
    assert.deepEqual(h.gets, [1, 2, 3, 4, 5])
    assert.equal((await h.call(first)).code, 'NOT_READY')
  } finally { resume.resolve() }
  failed(await done, 'SOURCE_RESTRICTED item=5 · 图片传输：HTTP 403，访问受限，请确认访问权限。')
  assert.equal((await h.call(first)).code, 'NOT_FOUND')
  assert.deepEqual(JSON.parse((await h.call({ action: 'list' })).message), [])
  assert.ok(!h.saved.size && !(await retained()).has(hash(h.images.get(1).png)))
})

real('XHS: a complete pinned PNG with the wrong measured dimensions must identify the failing slot', async t => {
  const h = album(t)
  h.note.imageList[4].height *= 2
  const id = await h.start(article)
  failed(await h.jobs.get(id), 'QUALITY_UNVERIFIED item=5')
  assert.equal((await h.call({ action: 'read', id, view: { fields: ['body'] } })).code, 'NOT_FOUND')
})

real('XHS: preserve repeated slots, verify pixels in requested order and recover the exact article through its last correction', async t => {
  const h = album(t), { mediaId } = await h.ready(article)
  assert.deepEqual(h.gets, order)
  const disk = await retained()
  assert.ok([...h.images.values()].every(v => disk.has(hash(v.png))))
  const items = [7, 3, 7, 2]
  const result = await h.page(mediaId, { items, crop: [0, 0.5, 1, 0.5] })
  assert.deepEqual(result.frames.map(f => f.item), items)
  assert.ok(result.frames.every(f => f.start === null && f.end === null))
  assert.equal(result.frames[0].ref, result.frames[2].ref)
  assert.notEqual(result.frames[0].ref, result.frames[3].ref)
  assert.equal(result.frames[0].image, result.frames[2].image)
  for (const i of [0, 1, 3]) pixels(result, i, h.images.get(order[items[i] - 1]).raw.subarray(stride / 2))
  const back = await h.page(mediaId, { refs: [result.frames[0].ref] })
  assert.equal(back.frames[0].item, 7)
  pixels(back, 0, h.images.get(2).raw)
  const first = await h.page(mediaId, { fields: ['catalog', 'body'] })
  assert.deepEqual(first.catalog.items.map(v => v.item), [1, 2, 3, 4, 5, 6, 7])
  assert.ok(first.cursor && !first.images.length)
  const rows = [...first.text]
  let cursor = first.cursor
  for (let i = 0; cursor && i < 4; ++i) {
    const next = await h.page(mediaId, { cursor })
    assert.ok(!next.images.length && next.version === first.version)
    rows.push(...next.text)
    cursor = next.cursor
  }
  assert.ok(!cursor)
  assert.equal(rows.map(row => row.text).join(''), body)
  const hit = await h.page(mediaId, undefined, { action: 'search', scope: ['body'], query: '取消' })
  assert.deepEqual(hit.coverage.searched, ['body'])
  assert.equal(hit.text[0].ref, rows.at(-1).ref)
  const last = await h.page(mediaId, { refs: [hit.text[0].ref] })
  assert.deepEqual([last.text[0].paragraph, last.text[0].text], [3, '更正：活动已取消。'])
})

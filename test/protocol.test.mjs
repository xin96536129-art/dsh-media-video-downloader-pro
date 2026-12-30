import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, writeFile, readFile, rm, symlink, utimes, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeProbe, probeCache, sessionJobs } from '../lib/protocol.mjs'
import { createDownloadPlan } from '../lib/download-plan.mjs'
import { createJob, settleJob } from '../lib/jobs.mjs'
import { evidenceStore } from '../lib/storage.mjs'
import { normalizeProxy, cookieOptions } from '../lib/settings.mjs'

const signed = 'https://cdn.invalid/asset?sig=do-not-forward'
const picture = { id: 'art', url: signed, label: '封面' }
const video = { id: 'hq', label: 'HD', height: 720, url: signed, backups: [signed] }
const audio = { id: 'a1', label: 'AAC', url: signed }
const info = { title: 'Demo', source: 'bilibili', headers: { Authorization: 'secret' },
  assets: { videos: [video], audios: [audio], avatar: signed, cover: signed, covers: [picture], images: [] } }
const result = describeProbe({ ...info, qualities: [video], audios: [audio], info })
assert.match(result.message, /variantId=hq/)
assert.match(result.message, /audioId=a1/)
assert.doesNotMatch(JSON.stringify(result), /secret|do-not-forward|cdn\.invalid/)
const cache = probeCache()
const preview = cache.put('source', info)
assert.doesNotMatch(JSON.stringify(preview), /secret|do-not-forward|cdn\.invalid/)
assert.equal(cache.photo(preview.assets.cover), signed)
assert.equal(preview.assets.cover, preview.assets.covers[0].url)
assert.equal(preview.canExtractAudio, true)
assert.equal(preview.assets.videos[0].merge, true)
const muted = { ...info, source: 'ytdlp', duration: 15, assets: { ...info.assets, audios: [],
  videos: [{ ...video, bandwidth: 800000, silent: true, parserState: signed }] } }
const plan = cache.put('silent', muted)
assert.doesNotMatch(JSON.stringify(plan), /cdn\.invalid|parserState/)
assert.equal(plan.canExtractAudio, false)
assert.equal(plan.assets.videos[0].size, 1500000)
assert.throws(() => createDownloadPlan(muted, { mode: 'audio' }), /音轨/)
assert.equal(cache.get('source', preview.ref), info)
assert.equal(cache.get('another', preview.ref), null)
for (let i = 0; i < 50; i++) cache.put(String(i), info)
assert.equal(cache.get('source', preview.ref), null)
assert.ok(!cache.photo(preview.assets.cover))
assert.equal(createDownloadPlan(info, { preset: 'hd', audioId: 'a1' }).video.id, 'hq')
assert.equal(createDownloadPlan(info, { pick: { videoId: 'hq', coverIds: ['art'] } }).video.id, 'hq')
for (const bad of [{ preset: 'sd' }, { variantId: 'fake' }, { audioId: 'fake' }, { pick: { videoId: 'fake' } }, { pick: { imageIds: ['expired'] } }]) {
  assert.throws(() => createDownloadPlan(info, bad))
}
const jobs = sessionJobs()
const job = createJob('demo', 'output', new AbortController())
jobs.started('session', job)
job.items.push({ status: 'done', file: 'a.mp4' }, { status: 'error', error: `failed ${signed}` })
settleJob(job)
const partial = jobs.inspect('session', job.id)
assert.ok(partial.partial && partial.status === 'done' && partial.message.includes('部分成功'))
assert.doesNotMatch(partial.message, /do-not-forward/)
assert.equal(jobs.inspect('other', job.id, true).ok, false)
const many = createJob('album', 'output', new AbortController())
jobs.started('session', many)
for (let i = 0; i < 28; i++) many.items.push({ status: 'done', file: `${i}.png` })
for (let i = 0; i < 2; i++) many.items.push({ status: 'error', error: '图片传输：HTTP 503，服务暂不可用' })
settleJob(many)
assert.match(jobs.inspect('session', many.id).message, /部分成功[\s\S]*任务项 29、30：图片传输：HTTP 503/)
assert.equal(normalizeProxy('socks5h://localhost:1080'), 'socks5h://localhost:1080')
console.log('PASS public metadata, opaque handles, selection validation, partial jobs and proxy')

const root = await mkdtemp(join(tmpdir(), 'vlens-boundary-'))
const state = join(root, 'video-lens'), work = join(root, 'work'), cfg = join(state, 'config.json')
Object.assign(process.env, { DSH_HOME: root, VLENS_WORK_DIR: work, VLENS_NO_AUTOPRUNE: '1' })
try {
  const { apply } = await import('../lib/index.js')
  let route
  const disposers = []
  apply({ tools: { register() {} }, effect: fn => disposers.push(fn()), get: k => k === 'webServer' && { register: d => { route = d.handler } } })
  async function request(method, path, body) {
    let value
    const res = { setHeader() {}, end(data) { value = data } }
    await route({ method, url: '/api/video-lens' + path, async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    } }, res, { principal: { kind: 'owner' }, signal: new AbortController().signal })
    return { status: res.statusCode, text: String(value) }
  }
  await mkdir(state)
  for (const path of ['/courtyard.webp', '/courtyard-wide.webp']) {
    const art = await request('GET', path)
    assert.equal(art.status, 200)
    assert.match(art.text, /^RIFF[\s\S]{4}WEBP/)
    assert.doesNotMatch(art.text, /EXIF|XMP |ICCP/)
  }
  assert.notEqual((await request('GET', '/another.webp')).status, 200)
  await writeFile(cfg, JSON.stringify({ oldSetting: 'persist', biliCookie: 'not-visible', workTtlHours: 0 }))
  const old = JSON.parse((await request('GET', '/settings')).text).settings
  assert.ok(old.needsMigration && old.hasSavedLogin && !JSON.stringify(old).includes('not-visible'))
  await Promise.all([{ sheetCanvas: 1000 }, { sheetCells: 4 }, { maxFrames: 20 }, { proxy: 'socks5://localhost:1080' }].map(async patch => {
    const res = await request('POST', '/settings', patch)
    assert.equal(res.status, 200)
    assert.doesNotMatch(res.text, /not-visible/)
  }))
  const next = JSON.parse(await readFile(cfg, 'utf8'))
  assert.deepEqual([next.oldSetting, next.biliCookie, next.maxFrames, next.sheetCanvas, next.sheetCells, next.proxy],
    ['persist', undefined, 20, 1000, 4, 'socks5://localhost:1080'])
  const { loadConfig } = await import('../lib/runtime.mjs')
  assert.ok((await loadConfig()).biliCookie === 'not-visible' && !JSON.stringify(next).includes('not-visible'))
  assert.equal((await request('POST', '/settings', { biliCookie: 'new' })).status, 400)
  assert.equal((await request('POST', '/settings', { cookieText: 'new' })).status, 400)
  const jar = join(root, 'dummy-jar.txt')
  await writeFile(jar, '# Netscape HTTP Cookie File\n')
  const browser = { cookiesFromBrowser: 'firefox' }
  const file = { cookiesFile: jar }
  assert.deepEqual(cookieOptions(browser), { source: 'browser', args: ['--cookies-from-browser', 'firefox'] })
  assert.deepEqual(cookieOptions({ ...file, ...browser }), { source: 'file', args: [] })
  assert.deepEqual(cookieOptions({ ...browser, cookiesFile: jar + '.missing' }), { source: 'none', args: [] })
  const sources = async () => {
    const { settings } = JSON.parse((await request('GET', '/settings')).text)
    return [settings.cookiesFile, settings.cookiesFromBrowser]
  }
  assert.equal((await request('POST', '/login/browser', { browser: 'firefox' })).status, 200)
  assert.ok(!(await loadConfig()).biliCookie)
  assert.deepEqual(await sources(), ['', 'firefox'])
  assert.equal((await request('POST', '/settings', file)).status, 200)
  assert.deepEqual(await sources(), [jar, ''], '保存文件后不能继续从浏览器传递另一个账号')
  assert.equal((await request('POST', '/settings', browser)).status, 200)
  assert.deepEqual(await sources(), ['', 'firefox'])
  assert.equal((await request('POST', '/settings', { ...file, ...browser })).status, 400)
  assert.equal((await request('POST', '/settings', { cookiesFile: root })).status, 400)
  assert.deepEqual(await sources(), ['', 'firefox'])
  await writeFile(cfg, JSON.stringify({ ...next, ...file, ...browser }))
  assert.deepEqual(await sources(), [jar, ''], '旧配置按面板原本显示的文件优先')
  await writeFile(cfg, JSON.stringify(next))
  console.log('PASS consistent Cookie source, conflict handling and legacy settings')
  const { fetchArtwork } = await import('../lib/engines/native-transfer.mjs')
  const { streamResponseToFile } = await import('../lib/engines/stream.mjs')
  const { decorate } = await import('../lib/engines/acquire.mjs')
  const unknown = decorate({ videos: [{ qn: 80, url: signed }] }, 'bilibili')
  assert.throws(() => createDownloadPlan(unknown, { preset: 'sd' }), /上限/)
  const fetchBefore = globalThis.fetch
  try {
    globalThis.fetch = () => { throw new Error('不应请求真实登录接口') }
    assert.equal(JSON.parse((await request('POST', '/qr/poll', { key: 'expired' })).text).state, 'expired')
    globalThis.fetch = async () => new Response('<html>not a picture</html>', { headers: { 'content-type': 'image/png' } })
    await assert.rejects(fetchArtwork('https://example.invalid/file.jpg'), /图片/)
    globalThis.fetch = async () => new Response(Buffer.from('89504e470d0a1a0a', 'hex'))
    assert.equal((await fetchArtwork('https://example.invalid/no-extension')).type, 'image/png')
    globalThis.fetch = async () => new Response('{}')
    await request('POST', '/login', { cookie: 'not-a-login' })
    assert.ok(!JSON.parse(await readFile(cfg, 'utf8')).biliCookie)
    assert.equal((await loadConfig()).biliCookie, process.platform === 'win32' && next.protectedValues.type === 'windows' ? 'not-visible' : '')
  } finally { globalThis.fetch = fetchBefore }
  for (const res of [new Response(''), new Response('denied', { headers: { 'content-type': 'text/html' } })]) {
    await assert.rejects(streamResponseToFile(res, join(root, 'movie.mp4')))
    await assert.rejects(stat(join(root, 'movie.mp4')), { code: 'ENOENT' })
  }
  await writeFile(cfg, '{')
  assert.equal((await request('POST', '/settings', { sheetCells: 3 })).status, 400)
  assert.equal(await readFile(cfg, 'utf8'), '{')
  await writeFile(cfg, JSON.stringify(next))
  const store = evidenceStore(state, work)
  const lease = await store.begin()
  const entry = { id: lease.id, workDir: lease.dir, sheets: [], lastAccess: new Date().toISOString() }
  await store.add('default', entry)
  const lock = await store.acquire('default', lease.id)
  await lease.release()
  assert.ok((await stat(lease.dir)).isDirectory())
  assert.equal((await store.cleanup('default', '', 0)).manual, 0)
  lock.release()
  for (const bad of ['{', 'null', 'true', '[]', '', undefined]) {
    assert.equal((await request('POST', '/cleanup', bad)).status, 400)
  }
  assert.equal((await request('GET', '/cleanup')).status, 405)
  assert.equal((await request('POST', '/cleanup', ' '.repeat(1024 * 1024 + 1))).status, 413)
  await assert.rejects(store.cleanup('default', 'mistyped-id', 0), /未清理/)
  assert.equal((await store.list('default')).length, 1)
  assert.equal((await request('POST', '/cleanup', {})).status, 200)
  assert.deepEqual(await readdir(work), [])
  assert.equal((await request('GET', '/image?p=' + encodeURIComponent(cfg))).status, 404)
  console.log('PASS bounded JSON, cleanup guards, concurrent settings, damaged-file preservation')
  const unauthorized = join(work, 'unrelated')
  await mkdir(unauthorized)
  await writeFile(join(unauthorized, 'other.json'), '{}')
  await utimes(unauthorized, new Date(0), new Date(0))
  for (const [i, dir] of [work, root, unauthorized].entries()) await store.add('sess', { id: 'record' + i, workDir: dir })
  await store.cleanup('sess', '', 1)
  assert.equal(await readFile(join(unauthorized, 'other.json'), 'utf8'), '{}')
  await symlink(state, join(work, 'junction'), process.platform === 'win32' ? 'junction' : 'dir')
  await writeFile(join(state, 'private.jpg'), 'fixture')
  assert.equal((await request('GET', '/image?p=' + encodeURIComponent(join(work, 'junction', 'private.jpg')))).status, 404)
  const shared = await store.begin()
  const rec = { ...entry, id: shared.id, workDir: shared.dir }
  await store.add('a/b', rec)
  assert.equal((await store.list('a_b')).length, 0)
  await store.add('a_b', rec)
  await store.cleanup('a/b', '', 0)
  assert.ok((await stat(shared.dir)).isDirectory())
  await store.cleanup('a_b', '', 0)
  await assert.rejects(stat(shared.dir), { code: 'ENOENT' })
  for (const fn of disposers) if (typeof fn === 'function') fn()
  console.log('PASS session key collisions, stale leases, shared folders and symlink containment')
} finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'vlens-routes-'))
const workDir = join(root, 'work'), downloadDir = join(root, 'downloads')
Object.assign(process.env, { DSH_HOME: root, VLENS_WORK_DIR: workDir, VLENS_NO_AUTOPRUNE: '1' })
after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
const { createPanelApi } = await import('../lib/http/index.mjs')
const { revealCommand } = await import('../lib/http/files.mjs')
const { decorate } = await import('../lib/engines/acquire.mjs')
const bili = await import('../lib/engines/bili.mjs')

// No server, credential store or real requests. Use explicit barriers, not timers,
// to let a settings write, logout, revocation or unload win a given race.
function pending() {
  const start = Promise.withResolvers(), finish = Promise.withResolvers()
  return { started: start.promise, resolve: finish.resolve, run(...args) { start.resolve(args); return finish.promise } }
}

function panel(t, overrides = {}) {
  const writes = []
  const { route, dispose } = createPanelApi({
    workDir, loadConfig: async () => ({ downloadDir }),
    persistSettings: async patch => { writes.push(patch); return {} }, ...overrides,
  })
  t.after(() => { dispose(); bili.setCookie('') })
  async function request(path, body, signal = new AbortController().signal) {
    const headers = new Headers()
    const res = { setHeader: (name, value) => headers.set(name, value), end(value) { this.value = value } }
    const req = {
      url: route.path + path, method: body === undefined ? 'GET' : 'POST',
      async *[Symbol.asyncIterator]() { yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) },
    }
    await route.handler(req, res, { principal: { kind: 'owner' }, signal })
    const data = headers.get('content-type')?.includes('json') ? JSON.parse(res.value) : res.value
    return { status: res.statusCode, data, headers }
  }
  return { request, dispose, writes }
}

const url = 'https://example.invalid/item'
const preview = () => ({ ok: true, info: decorate({ title: 'sample', duration: 2,
  videos: [{ id: 'fixture', url: url + '/media' }], cover: url + '/cover' }, 'browser') })

test('only declared routes dispatch, with bounded JSON and a server-selected action', async t => {
  const calls = []
  const { request } = panel(t, {
    execute(args, exec) { calls.push([args, exec.signal]); return { ok: true } },
    readState: () => ({ ok: true, fixture: 1 }), listDownloads: (limit, dir) => [limit, dir],
  })
  for (const action of ['cleanup', 'understand', 'zoom', 'list']) {
    assert.equal((await request('/' + action, { action: 'download', n: 1 })).status, 200)
    const [args, signal] = calls.at(-1)
    assert.deepEqual(args, { action, n: 1 })
    assert.equal(signal.aborted, false)
  }
  assert.equal((await request('/list')).data.ok, true)
  assert.equal((await request('/state')).data.fixture, 1)
  assert.deepEqual((await request('/history?limit=999')).data, { ok: true, items: [500, downloadDir], downloadDir })
  assert.equal((await request('/not-found', {})).status, 404)
  assert.equal((await request('/cleanup')).status, 405)
  assert.equal((await request('/cleanup', 'invalid body', { aborted: false })).status, 403)
  assert.equal((await request('/cleanup', '[]')).status, 400)
  assert.equal((await request('/cleanup', ' '.repeat(1024 * 1024 + 1))).status, 413)
  assert.equal(calls.length, 5)
})

test('preview IDs bind URL, media and image handles to the current settings', async t => {
  const probes = [], jobs = []
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from('89504e470d0a1a0a', 'hex')))
  const { request } = panel(t, {
    universalProbe() { const p = preview(); probes.push(p.info); return p },
    download(input) { jobs.push(input); return { id: 'job' } },
    persistSettings(patch) { if (patch.invalid) throw new Error('not saved'); return {} },
  })
  const { data } = await request('/probe', { url })
  assert.ok(data.info.ref)
  assert.ok(!JSON.stringify(data).includes(url))
  const handle = '/image?url=' + encodeURIComponent(data.info.assets.cover)
  assert.equal((await request('/image?url=' + encodeURIComponent(url))).status, 404)
  assert.equal((await request(handle)).headers.get('content-type'), 'image/png')
  assert.equal((await request('/settings', { invalid: true })).status, 400)
  const args = { url, info: { ref: data.info.ref, assets: {} }, pick: { videoId: 'fixture' } }
  assert.deepEqual((await request('/download', args)).data, { ok: true, job: { id: 'job' } })
  assert.deepEqual(jobs[0].args, args)
  assert.equal(jobs[0].info, probes[0])
  assert.equal(probes.length, 1)
  // Previously a new probe replaced the row the owner had actually seen.
  for (const input of [{ ...args, url: url + '/other' }, { ...args, info: {} }, { url, pick: args.pick }]) {
    const answer = await request('/download', input)
    assert.equal(answer.status, 400)
    assert.match(answer.data.message, /重新解析/)
  }
  assert.equal(jobs.length, 1)
  assert.equal(probes.length, 1)
  await request('/settings', { sheetCells: 4 })
  assert.equal((await request(handle)).status, 404)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal((await request('/download', args)).status, 400)
  assert.equal(probes.length, 1)
  assert.equal(jobs.length, 1)
  assert.equal((await request('/download', { url, preset:'highest' })).data.ok, true)
  assert.equal(jobs[1].info, probes[1])
})

test('an expired panel preview cannot silently become a new rendition under the same ID', async t => {
  let probes = 0, jobs = 0
  t.mock.timers.enable({ apis:['Date'], now:1000 })
  const { request } = panel(t, { universalProbe() {
    const p = preview()
    Object.assign(p.info.assets.videos[0], ++probes === 1 ? { height:1080, fps:60 } : { height:720, fps:30 })
    return p
  }, download() { jobs++; return { id:'wrong' } } })
  const { data:{ info } } = await request('/probe', { url })
  t.mock.timers.tick(600001)
  const reply = await request('/download', { url, info, pick:{ videoId:info.assets.videos[0].id } })
  assert.equal(reply.status, 400); assert.match(reply.data.message, /重新解析/)
  assert.equal(probes, 1); assert.equal(jobs, 0)
})

async function invalidate(event, peer, api) {
  if (event === 'dispose') api.dispose()
  else if (event === 'revoke') peer.abort()
  else assert.equal((await api.request('/' + event, {})).status, 200)
}

for (const event of ['settings', 'logout', 'revoke', 'dispose']) {
  for (const path of ['/probe', '/download']) {
    test(`late ${path} result discarded after ${event}`, async t => {
      const probe = pending(), peer = new AbortController()
      const jobs = []
      const api = panel(t, { universalProbe: probe.run, download: input => jobs.push(input) })
      const result = api.request(path, { url }, peer.signal)
      const [, signal] = await probe.started
      await invalidate(event, peer, api)
      assert.ok(signal.aborted)
      probe.resolve(preview())
      const reply = await result
      assert.equal(reply.status, event === 'settings' || event === 'logout' ? 400 : 403)
      assert.equal(reply.data.ok, false)
      assert.equal(jobs.length, 0)
      if (event === 'dispose') assert.equal((await api.request('/jobs')).status, 403)
    })
  }
}

test('a settings change cancels the last async gap before a cached job starts', async t => {
  const launch = pending()
  const { request } = panel(t, {
    universalProbe: preview,
    async download({ signal }) { await launch.run(); signal.throwIfAborted(); return { id: 'too-late' } },
  })
  const { data: { info } } = await request('/probe', { url })
  const job = request('/download', { url, info })
  await launch.started
  await request('/settings', { sheetCells: 2 })
  launch.resolve()
  assert.equal((await job).status, 400)
})

test('revoked peer cannot receive an in-flight QR or leave a pollable key', async t => {
  const peer = new AbortController()
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    peer.abort()
    return Response.json({ code: 0, data: { url, qrcode_key: 'revoked' } })
  })
  const { request } = panel(t)
  const result = await request('/qr/start', {}, peer.signal)
  assert.equal(result.status, 403)
  assert.ok(!result.data.key)
  assert.equal((await request('/qr/poll', { key: 'revoked' })).data.state, 'expired')
  assert.equal(fetch.mock.callCount(), 1)
})

test('discarded responses stop pending submissions and detach listeners without revoking the owner', async t => {
  const probe = pending(), peer = new AbortController(), res = new EventEmitter()
  const submitted = []
  const api = createPanelApi({ workDir, universalProbe:probe.run, download:args=>submitted.push(args) })
  t.after(api.dispose)
  const req = { url:api.route.path+'/download', method:'POST',
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({url})) } }
  const result = api.route.handler(req,res,{principal:{kind:'owner'},signal:peer.signal})
  const [,active] = await probe.started
  res.emit('close')
  probe.resolve(preview())
  await result
  assert.equal(active.aborted,true)
  assert.equal(peer.signal.aborted,false)
  assert.equal(submitted.length,0)
  assert.equal(res.listenerCount('close'),0)
})

test('logout aborts upstream preview, account and QR work rather than just ignoring the response', async t => {
  const signals=[], ready=Promise.withResolvers(), release=Promise.withResolvers()
  t.mock.method(globalThis,'fetch',async (_, {signal})=>{
    signals.push(signal)
    if (signals.length===3) ready.resolve()
    await release.promise
    signal.throwIfAborted()
    throw new Error('uncanceled fetch')
  })
  const {request}=panel(t,{universalProbe:preview,loadConfig:async()=>({biliCookie:'fixture'})})
  const {data:{info}}=await request('/probe',{url})
  const calls=[request('/image?url='+encodeURIComponent(info.assets.cover)), request('/qr/start',{}),request('/login/status')]
  try {
    await ready.promise
    assert.equal((await request('/logout',{})).data.ok,true)
    assert.deepEqual(signals.map(s=>s.aborted),[true,true,true])
  } finally { release.resolve(); await Promise.all(calls) }
})

test('new QR replaces an earlier poll, even while that poll verifies the account', async t => {
  const check = pending()
  let key = 0
  t.mock.method(globalThis, 'fetch', async target => {
    const path = new URL(target).pathname
    if (path.endsWith('/generate')) return Response.json({ code: 0, data: { url, qrcode_key: String(++key) } })
    if (path.endsWith('/poll')) return Response.json({ data: { code: 0 } }, { headers: { 'Set-Cookie': 'fixture=value' } })
    await check.run()
    return Response.json({ data: { isLogin: true } })
  })
  const { request, writes } = panel(t)
  const first = await request('/qr/start', {})
  assert.match(first.data.svg, /<svg/)
  const poll = request('/qr/poll', { key: first.data.key })
  await check.started
  const second = await request('/qr/start', {})
  check.resolve()
  assert.equal((await poll).data.ok, false)
  assert.equal(writes.length, 0)
  assert.equal((await request('/qr/poll', { key: first.data.key })).data.state, 'expired')
  assert.equal((await request('/qr/poll', { key: second.data.key })).data.state, 'ok')
  assert.equal(writes.length, 1)
  assert.equal((await request('/qr/poll', { key: second.data.key })).data.state, 'expired')
})

for (const event of ['logout', 'settings', 'revoke', 'dispose']) {
  test(`late account verification cannot restore login after ${event}`, async t => {
    const check = pending(), peer = new AbortController()
    t.mock.method(globalThis, 'fetch', check.run)
    const api = panel(t)
    const result = api.request('/login', { cookie: 'synthetic' }, peer.signal)
    await check.started
    await invalidate(event, peer, api)
    check.resolve(Response.json({ data: { isLogin: true } }))
    assert.equal((await result).data.ok, false)
    assert.ok(api.writes.every(patch => !patch.biliCookie))
    assert.equal(bili.hasCookie(), false)
  })
}

test('logout while a verified login commits does not restore the previous account in memory', async t => {
  const save = pending(), loading = pending()
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { isLogin: true } }))
  const { request } = panel(t, { loadConfig: loading.run, persistSettings: save.run })
  const login = request('/login', { cookie: 'synthetic' })
  await save.started
  const logout = request('/logout', {})
  save.resolve({})
  await loading.started
  assert.equal((await login).data.ok, false)
  assert.equal(bili.hasCookie(), false)
  loading.resolve({})
  assert.equal((await logout).data.ok, true)
})

test('account changes queued behind another write re-check permission on their turn', async t => {
  const save = pending(), peer = new AbortController()
  let commits = 0
  const { request } = panel(t, { persistSettings() { commits++; return save.run() } })
  const first = request('/settings', { sheetCells: 2 })
  await save.started
  const second = request('/login/browser', { browser: 'firefox' }, peer.signal)
  await new Promise(resolve => setImmediate(resolve))
  peer.abort()
  save.resolve({})
  assert.equal((await first).status, 200)
  assert.equal((await second).status, 403)
  assert.equal(commits, 1)
})

test('logout detaches an external jar without rewriting it or reimporting the old mirror', async t => {
  const custom = join(root, 'fixture.txt'), mirror = join(root, 'video-lens', 'cookies.txt')
  const row = host => `${host}\tTRUE\t/\tTRUE\t0\tname\tfixture\n`
  await mkdir(join(root, 'video-lens'), { recursive: true })
  for (const file of [custom, mirror]) await writeFile(file, row('#HttpOnly_.bilibili.com') + row('notbilibili.com'))
  const { request, writes } = panel(t, { loadConfig: async () => ({ cookiesFile: custom }) })
  assert.equal((await request('/logout', {})).data.ok, true)
  assert.equal(await readFile(custom, 'utf8'), row('#HttpOnly_.bilibili.com') + row('notbilibili.com'))
  assert.deepEqual(writes[0], { biliCookie: '', cookiesFile: '', cookiesFromBrowser: '', cookieText: '' })
})

test('revocation between staging and rename preserves the original file and removes the staged copy', async () => {
  const { atomicWrite } = await import('../lib/storage.mjs')
  const { readdir } = await import('node:fs/promises')
  const dir = join(root, 'atomic'), file = join(dir, 'fixture')
  await atomicWrite(file, 'previous')
  await assert.rejects(atomicWrite(file, 'stale', () => { throw new Error('revoked') }), /revoked/)
  assert.equal(await readFile(file, 'utf8'), 'previous')
  assert.deepEqual(await readdir(dir), ['fixture'])
})

for (const fault of ['revoke', 'disk']) {
  test(`failed protected import leaves existing files untouched and invalidates previews on ${fault}`, async t => {
    const mirror = join(root, 'video-lens', 'cookies.txt'), peer = new AbortController()
    await mkdir(join(root, 'video-lens'), { recursive: true })
    await writeFile(mirror, 'original')
    let probes = 0
    const { request } = panel(t, {
      universalProbe: () => { probes++; return preview() }, download: () => ({ id: 'ok' }),
      loadConfig: async () => ({ cookiesFile: mirror }),
      persistSettings: async (patch, check) => {
        assert.equal(patch.cookiesFile, '')
        assert.match(patch.cookieText, /example\.invalid/)
        if (fault === 'revoke') peer.abort()
        check()
        throw new Error('synthetic disk failure')
      },
    })
    const { data: { info } } = await request('/probe', { url })
    const result = await request('/login/cookies', { domain: 'example.invalid', text: 'demo=fixture' }, peer.signal)
    assert.equal(result.status, fault === 'revoke' ? 403 : 500)
    assert.equal(await readFile(mirror, 'utf8'), 'original')
    assert.equal((await request('/download', { url, info })).status, 400)
    assert.equal(probes, 1)
    assert.equal((await request('/download', { url })).data.ok, true)
    assert.equal(probes, 2)
  })
}

test('queued native preparation cannot race a new account or restore a stale mirror', async t => {
  const { createMediaAccess } = await import('../lib/media-access.mjs')
  const loading = pending(), access = createMediaAccess(loading.run)
  const api = panel(t, { access })
  const active = access.revision()
  const prep = access.prepareProbe(active)
  await loading.started
  const logout = api.request('/logout', {})
  await new Promise(resolve => setImmediate(resolve))
  loading.resolve({ biliCookie: 'synthetic' })
  await assert.rejects(prep, /重新解析/)
  assert.equal((await logout).data.ok, true)
  assert.equal(bili.hasCookie(), false)
})

test('manual sign-in invalidates a pending QR even when verification fails', async t => {
  t.mock.method(globalThis, 'fetch', async target => new URL(target).pathname.endsWith('/generate')
    ? Response.json({ code: 0, data: { url, qrcode_key: 'fixture' } }) : Response.json({ data: { isLogin: false } }))
  const { request } = panel(t)
  const { data: { key } } = await request('/qr/start', {})
  assert.equal(key, 'fixture')
  assert.equal((await request('/login', { cookie: 'invalid' })).data.ok, false)
  assert.equal((await request('/qr/poll', { key })).data.state, 'expired')
})

test('image and reveal boundaries reject sibling and linked directories; artwork stays fixed', async t => {
  const sibling = workDir + '-other', junction = join(workDir, 'link')
  for (const dir of [workDir, sibling, downloadDir]) {
    await mkdir(dir)
    await writeFile(join(dir, 'image.png'), 'fixture')
  }
  await symlink(sibling, junction, process.platform === 'win32' ? 'junction' : 'dir')
  const { request } = panel(t)
  const image = dir => request('/image?p=' + encodeURIComponent(join(dir, 'image.png')))
  assert.equal((await image(workDir)).headers.get('cache-control'), 'no-store')
  assert.equal((await image(downloadDir)).status, 404)
  for (const dir of [sibling, junction]) {
    assert.equal((await image(dir)).status, 404)
    assert.equal((await request('/open', { path: join(dir, 'image.png') })).status, 400)
  }
  for (const path of ['/courtyard.webp', '/courtyard-wide.webp']) {
    const { data, headers } = await request(path)
    assert.equal(data.toString('ascii', 8, 12), 'WEBP')
    assert.equal(headers.get('x-content-type-options'), 'nosniff')
    assert.equal(headers.get('cache-control'), 'private, max-age=86400')
  }
  assert.equal((await request('/folder-picker')).status, 405)
  for (const char of ['"', '\r', '\n', '\0']) {
    assert.throws(() => revealCommand('example' + char, false, 'win32'), { statusCode: 400 })
  }
  const path = join(downloadDir, 'demo 1.mp4')
  assert.deepEqual(revealCommand(path, false, 'win32'), {
    cmd: 'explorer.exe', args: [`/select,"${path}"`], windowsVerbatimArguments: true,
  })
  assert.deepEqual(revealCommand(path, false, 'linux').args, [downloadDir])
})

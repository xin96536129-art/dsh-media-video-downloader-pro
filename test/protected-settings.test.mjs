import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'vlens-protected-'))
Object.assign(process.env, { DSH_HOME: home, VLENS_WORK_DIR: join(home, 'work'), VLENS_NO_AUTOPRUNE: '1' })
after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }))
const { settingsStore } = await import('../lib/settings.mjs')
const { createPanelApi } = await import('../lib/http/index.mjs')
const { configuredCookie, prepare } = await import('../lib/engines/acquire.mjs')
const { hasCookie } = await import('../lib/engines/bili.mjs')
const dir = join(home, 'video-lens'), file = join(dir, 'config.json')
const mirror = join(dir, 'cookies.txt')
const store = () => settingsStore(file, () => {})
const login = randomUUID(), other = randomUUID(), proxySecret = randomUUID(), query = randomUUID()
const proxy = `socks5h://user:${proxySecret}@proxy.invalid:1080/private?auth=${query}`
const jar = ['# Netscape HTTP Cookie File', `.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\t${login}`,
  `.example.org\tTRUE\t/\tTRUE\t0\tother\t${other}`, ''].join('\n')
function clean(value) {
  const text = JSON.stringify(value)
  for (const secret of [login, other, query, proxySecret]) assert.ok(!text.includes(secret), 'secret outside private boundary')
}

test('protected login, proxy and private jar survive unrelated changes, never appear in responses or cleartext files', async t => {
  const s = store()
  await mkdir(dir)
  const initial = await s.writeSettings({ proxy, biliCookie: login, cookieText: jar })
  clean(initial)
  assert.ok(initial.hasSavedLogin && !initial.needsMigration)
  assert.equal(initial.proxy, 'socks5h://proxy.invalid:1080')
  assert.ok(initial.proxyProtected && initial.hasImportedCookies)
  clean(await s.writeSettings({ sheetCells: 4 }))
  clean(await s.readSettings())
  clean(await readFile(file, 'utf8'))
  const fresh = await store().loadConfig()
  if (process.platform === 'win32' && process.permission?.has('child') !== false) {
    assert.equal(initial.secretStorage, 'windows')
    assert.ok(fresh.proxy === proxy && fresh.biliCookie === login && fresh.cookieText === jar)
  } else {
    assert.equal(initial.secretStorage, 'session')
    clean(fresh)
  }
  const before = await readFile(file, 'utf8')
  await assert.rejects(s.writeSettings({ proxy: '' }, () => { throw Error('revoked') }), /revoked/)
  assert.ok(await readFile(file, 'utf8') === before && (await s.loadConfig()).proxy === proxy)
  const api = createPanelApi({ ...s, persistSettings: s.writeSettings })
  t.after(api.dispose)
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  async function post(path, body) {
    const req = { method: 'POST', url: api.route.path + '/' + path,
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }
    const res = { setHeader() {}, end(data) { this.payload = JSON.parse(data) } }
    await api.route.handler(req, res, peer)
    clean(res.payload)
    assert.equal(res.statusCode, 200)
    assert.ok(res.payload.ok)
    clean(await readFile(file, 'utf8'))
  }
  await post('login/cookies', { text: jar })
  assert.ok(configuredCookie(await s.loadConfig()).includes(login))
  await post('logout', {})
  const remaining = await s.loadConfig()
  assert.ok(!remaining.biliCookie && !remaining.cookieText.includes(login) && remaining.cookieText.includes(other))
  await post('settings', { cookiesFile: '', proxy: '' })
  clean(await s.loadConfig())
  assert.equal((await s.readSettings()).secretStorage, 'none')
  assert.deepEqual(await readdir(dir), ['config.json'])

  const original = join(home, 'original.txt')
  await writeFile(original, jar)
  await post('settings', { cookiesFile: original })
  await prepare(await s.loadConfig())
  assert.ok(hasCookie())
  assert.deepEqual(await readdir(dir), ['config.json'])
  await writeFile(mirror, jar) // residue left by an older release
  await writeFile(join(dir, 'ttwid.json'), '{}')
  await post('logout', {})
  await prepare(await s.loadConfig())
  assert.ok(!hasCookie() && !(await s.loadConfig()).cookiesFile)
  assert.ok(await readFile(original, 'utf8') === jar)
  assert.deepEqual(await readdir(dir), ['config.json'])
})

test('a corrupt or foreign protected record cannot be silently overwritten', async () => {
  const bad = JSON.stringify({ protectedValues: { type: 'windows', id: 'AA==' } })
  await writeFile(file, bad)
  await assert.rejects(store().writeSettings({ sheetCells: 6 }), /无法解锁/)
  assert.ok(await readFile(file, 'utf8') === bad)
})

test('a protection failure cannot replace existing settings or leave a plaintext temporary file', async () => {
  const broken = settingsStore(file, () => {}, { read: async () => ({}), stage: async () => { throw Error('unavailable') } })
  const before = await readFile(file, 'utf8')
  await assert.rejects(broken.writeSettings({ proxy }), /unavailable/)
  assert.ok(await readFile(file, 'utf8') === before)
  assert.deepEqual(await readdir(dir), ['config.json'])
})

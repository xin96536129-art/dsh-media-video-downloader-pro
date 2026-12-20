import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'vlens-admission-'))
Object.assign(process.env, { DSH_HOME: root, VLENS_WORK_DIR: join(root, 'work'), VLENS_NO_AUTOPRUNE: '1' })
const { apply } = await import('../lib/index.js')
const routes = new Set(), effects = []
const server = { register(route) { routes.add(route); return () => routes.delete(route) } }
apply({ tools: { register: () => () => {} }, get: k => k === 'webServer' && server, effect: fn => effects.push(fn()) })
const [route] = routes
after(async () => {
  for (const dispose of effects.reverse()) dispose()
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
  assert.equal(routes.size, 0)
})

async function request(peer, method, path, onRead) {
  let consumed = false
  const req = {
    method, url: `/api/video-lens/${path}`, headers: { 'x-role': 'owner' },
    async *[Symbol.asyncIterator]() { consumed = true; onRead?.(); yield Buffer.from('{"sheetCells":5}') },
  }
  const headers = new Headers()
  const res = { setHeader: (k, v) => headers.set(k, v), end(body) { this.body = body } }
  await route.handler(req, res, peer)
  return { status: res.statusCode, headers, consumed, body: res.body }
}

test('one authenticated prefix covers the whole panel', () => {
  assert.equal(routes.size, 1)
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/api/video-lens')
  assert.equal(route.auth, 'required')
})

const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
for (const [name, peer, status] of [
  ['missing peer', undefined, 401], ['missing principal', {}, 403],
  ['missing lifetime', { principal: owner.principal }, 403],
  ['non-owner', { ...owner, principal: { kind: 'viewer' } }, 403],
  ['revoked peer', { ...owner, signal: AbortSignal.abort() }, 403],
]) {
  test(`${name}: refuse before reading the body, performing I/O or dispatching`, async () => {
    for (const [method, path] of [['GET', 'jobs'], ['GET', 'courtyard.webp'], ['GET', 'image'],
      ['POST', 'settings'], ['POST', 'download'], ['POST', 'login'], ['POST', 'open'], ['POST', 'cleanup']]) {
      const r = await request(peer, method, path)
      assert.equal(r.status, status, path)
      assert.equal(r.headers.get('Cache-Control'), 'no-store')
      assert.equal(JSON.parse(r.body).ok, false)
      assert.equal(r.consumed, false)
    }
    assert.deepEqual(await readdir(root), [])
  })
}

test('revocation during upload prevents the pending write', async () => {
  const ctl = new AbortController()
  const r = await request({ ...owner, signal: ctl.signal }, 'POST', 'settings', () => ctl.abort())
  assert.equal(r.status, 403)
  assert.deepEqual(await readdir(root), [])
})

test('an admitted owner can read and save settings', async () => {
  const r = await request(owner, 'POST', 'settings')
  assert.equal(r.status, 200)
  assert.ok(r.consumed)
  const config = JSON.parse(await readFile(join(root, 'video-lens', 'config.json'), 'utf8'))
  assert.equal(config.sheetCells, 5)
  assert.equal(JSON.parse((await request(owner, 'GET', 'settings')).body).settings.sheetCells, 5)
})

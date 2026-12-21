import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, afterEach, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'native-scope-'))
process.env.DSH_HOME = join(root, 'home')
process.env.VLENS_WORK_DIR = join(root, 'work')
const { COOKIE_FILE, STATE_ROOT } = await import('../lib/engines/paths.mjs')
const TTWID_FILE = join(STATE_ROOT, 'ttwid.json') // legacy 2.1.1 cache
const { prepare, configuredCookie, clearCredentials } = await import('../lib/engines/acquire.mjs')
const { parseNetscapeCookies, cookieMatchesHost, cookieMatchesUrl } = await import('../lib/engines/cookies.mjs')
const bili = await import('../lib/engines/bili.mjs')
const { douyinProbe, resolveAwemeId } = await import('../lib/engines/douyin.mjs')
const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch; clearCredentials() })
after(() => rm(root, { recursive: true, force: true }))

function row(domain, name, { sub = true, path = '/', secure = true, expires = 0, value = 'test' } = {}) {
  return [domain, sub ? 'TRUE' : 'FALSE', path, secure ? 'TRUE' : 'FALSE', expires, name, value].join('\t')
}
const bv = 'BV' + '1'.repeat(10)
const note = 'https://www.douyin.com/note/' + '2'.repeat(18)
const gallery = () => {
  const item = { desc: 'Fixture', images: [{ url_list: ['https://gallery.invalid/file'] }] }
  const data = { loaderData: { fixture: { videoInfoRes: { item_list: [item] } } } }
  return new Response(`<script>window._ROUTER_DATA = ${JSON.stringify(data)}</script>`)
}
const nav = () => Response.json({ code: 0, data: { isLogin: true, wbi_img: { img_url: 'a'.repeat(32), sub_url: 'b'.repeat(32) } } })
const names = cookie => cookie ? cookie.split('; ').map(pair => pair.split('=')[0]).sort() : []

test('B 站仅固定接口按当前 URL 选取 Cookie；二维码、短链、图片不继承登录态', async () => {
  const cookieText = [
    row('#HttpOnly_.BILIBILI.com', 'common'), row('api.bilibili.com', 'api', { sub: false }),
    row('www.bilibili.com', 'www', { sub: false }), row('bilibili.com', 'parent', { sub: false }),
    row('.bilibili.com', 'view', { path: '/x/web-interface/view' }), row('.bilibili.com', 'nav', { path: '/x/web-interface/nav' }),
    row('.bilibili.com', 'play', { path: '/x/player/' }), row('.bilibili.com', 'prefix', { path: '/x/web' }),
    row('.bilibili.com', 'expired', { expires: 1 }), row('.bilibili.com', 'bad', { expires: 'invalid' }),
    row('.com', 'public'), row('.bilibili.com', 'unsafe', { value: 'x; extra=wrong' }),
  ].join('\n')
  const cookiesFile = join(root, 'external')
  await mkdir(STATE_ROOT, { recursive: true })
  await writeFile(COOKIE_FILE, 'untouched')
  await writeFile(cookiesFile, cookieText)
  const cfg = { cookiesFile, cookieText: row('.bilibili.com', 'shadow') }
  await prepare(cfg)
  const requests = []
  globalThis.fetch = async (url, { headers, redirect }) => {
    const { hostname, pathname } = new URL(url)
    const endpoint = pathname.split('/').at(-1)
    requests.push([endpoint, names(new Headers(headers).get('cookie')), redirect])
    if (hostname === 'b23.tv') return Response.redirect(`https://www.bilibili.com/video/${bv}`)
    if (hostname === 'i.hdslb.com') return new Response(Uint8Array.of(255, 216, 255))
    if (hostname === 'passport.bilibili.com') return Response.json({ code: 0, data: { qrcode_key: 'test', code: 86101 } })
    assert.equal(hostname, 'api.bilibili.com')
    if (endpoint === 'nav') return nav()
    return Response.json({ code: 0, data: { bvid: bv, cid: 1 } })
  }
  await bili.loginStatus()
  await bili.probe(bv)
  await bili.qrGenerate()
  await bili.qrPoll('test')
  await bili.expandBiliShort('https://b23.tv/short')
  await bili.fetchBytes('https://i.hdslb.com/image')
  assert.deepEqual(requests, [
    ['nav', ['api', 'common', 'nav'], 'error'], ['view', ['api', 'common', 'view'], 'error'],
    ['nav', ['api', 'common', 'nav'], 'error'], ['playurl', ['api', 'common', 'play'], 'error'],
    ['generate', [], 'error'], ['poll', [], 'error'], ['short', [], 'manual'], ['image', [], undefined],
  ])
  assert.deepEqual(names(configuredCookie(cfg)), ['api', 'common', 'nav'])
  await prepare({ ...cfg, biliCookie: 'Cookie: manual=fixture' })
  await bili.loginStatus()
  assert.deepEqual(requests.at(-1)[1], ['manual'])
  await prepare({ cookiesFile: join(root, 'missing') })
  assert.equal(bili.hasCookie(), false)
  await prepare({})
  assert.equal(await readFile(COOKIE_FILE, 'utf8'), 'untouched')
  assert.ok(await readFile(cookiesFile, 'utf8') === cookieText)
})

test('B 站短链不跟随站外跳转，也不把重定向中的视频号交给已登录的 API', async () => {
  await prepare({ cookieText: row('.bilibili.com', 'session') })
  let count = 0
  globalThis.fetch = async () => {
    count++
    return Response.redirect(`https://other.invalid/video/${bv}`)
  }
  await assert.rejects(bili.probe('https://b23.tv/short'))
  assert.equal(count, 1)
})

test('Cookie 匹配检查 Secure、主机、路径边界及发送时刻', () => {
  const [c] = parseNetscapeCookies(row('example.invalid', 'test', { path: '/a', expires: 10 }))
  const match = (url, now = 9) => cookieMatchesUrl(c, new URL(url), now)
  assert.ok(match('https://example.invalid/a'))
  assert.ok(match('https://cdn.example.invalid/a/v'))
  assert.ok(!match('http://example.invalid/a'))
  assert.ok(!match('https://otherexample.invalid/a'))
  assert.ok(!match('https://example.invalid/ab'))
  assert.ok(!match('https://example.invalid/a', 10))
  assert.ok(cookieMatchesHost(c, 'cdn.example.invalid', 9))
  assert.ok(!cookieMatchesHost({ ...c, includeSubdomains: false }, 'cdn.example.invalid', 9))
  assert.ok(!cookieMatchesHost({ ...c, domain: '0.0.1' }, '127.0.0.1', 9))
})

test('抖音只取适用的匿名标识；过期、同路径替换及切换来源立即生效，不读写旧缓存', async t => {
  await mkdir(STATE_ROOT, { recursive: true })
  const old = JSON.stringify({ at: Date.now(), ttwid: 'legacy' })
  await writeFile(TTWID_FILE, old)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let expected = ''
  const observed = []
  globalThis.fetch = async (url, { headers, redirect }) => {
    observed.push([new URL(url).hostname, (new Headers(headers).get('cookie') || '') === expected, redirect])
    return gallery()
  }
  const cookiesFile = join(root, 'douyin')
  const ignored = [
    row('douyin.com.invalid', 'ttwid'), row('.notdouyin.com', 'ttwid'), row('.iesdouyin.com', 'ttwid', { expires: 1 }),
    row('.iesdouyin.com', 'login'), row('iesdouyin.com', 'ttwid', { sub: false }), row('.iesdouyin.com', 'ttwid', { path: '/other' }),
    row('.douyin.com', 'ttwid', { value: 'cross-site' }),
  ].join('\n')
  await writeFile(cookiesFile, ignored)
  await prepare({ cookiesFile })
  await douyinProbe(note)
  await writeFile(cookiesFile, row('.iesdouyin.com', 'ttwid', { value: 'first' }))
  await prepare({ cookiesFile })
  expected = 'ttwid=first'
  await douyinProbe(note)
  await writeFile(cookiesFile, row('.iesdouyin.com', 'ttwid', { value: 'fresh', expires: Math.floor(now / 1000) + 1 }))
  await prepare({ cookiesFile })
  expected = 'ttwid=fresh'
  await douyinProbe(note)
  now += 2000
  expected = ''
  await douyinProbe(note)
  await prepare({ cookieText: row('www.iesdouyin.com', 'ttwid', { sub: false, path: '/share', value: 'new' }) })
  expected = 'ttwid=new'
  await douyinProbe(note)
  assert.deepEqual(observed, Array(5).fill(['www.iesdouyin.com', true, 'error']))
  assert.ok(await readFile(TTWID_FILE, 'utf8') === old)
})

test('抖音短链逐跳重选，拦截降级、伪域、用户信息及跨站跳转', async () => {
  await prepare({ cookieText: row('v.douyin.com', 'ttwid', { sub: false }) })
  const calls = []
  let target = note
  globalThis.fetch = async (url, { headers, redirect }) => {
    const host = new URL(url).hostname
    calls.push([host, new Headers(headers).has('cookie'), redirect])
    return host === 'v.douyin.com' ? Response.redirect(target) : new Response('')
  }
  const short = 'https://v.douyin.com/test'
  assert.equal(await resolveAwemeId(short), '2'.repeat(18))
  assert.deepEqual(calls, [['v.douyin.com', true, 'manual'], ['www.douyin.com', false, 'manual']])
  await prepare({ cookieText: row('.douyin.com', 'ttwid') })
  calls.length = 0
  target = note.replace('www.douyin.com', 'www.iesdouyin.com')
  await resolveAwemeId(short)
  assert.deepEqual(calls, [['v.douyin.com', true, 'manual'], ['www.iesdouyin.com', false, 'manual']])
  for (target of ['https://www.douyin.com.invalid/', 'https://other.invalid/', 'http://v.douyin.com/plain', 'https://user@www.douyin.com/']) {
    calls.length = 0
    await assert.rejects(resolveAwemeId(short))
    assert.equal(calls.length, 1)
  }
})

test('B 站切换身份后，迟到的 WBI 响应不能写入新缓存或继续旧探测', async () => {
  await prepare({ biliCookie: 'first=fixture', proxy: 'proxy.invalid' })
  const started = Promise.withResolvers(), late = Promise.withResolvers()
  const seen = []
  globalThis.fetch = async (url, { headers }) => {
    const endpoint = new URL(url).pathname.split('/').at(-1)
    seen.push([endpoint, names(new Headers(headers).get('cookie'))])
    if (endpoint !== 'nav') return Response.json({ code: 0, data: { bvid: bv, cid: 1 } })
    if (seen.length === 2) { started.resolve(); await late.promise }
    return nav()
  }
  const stale = bili.probe(bv)
  await started.promise
  clearCredentials()
  assert.equal(bili.hasCookie(), false)
  assert.ok(!bili.getProxy())
  await prepare({ biliCookie: 'second=fixture' })
  late.resolve()
  await assert.rejects(stale)
  await bili.probe(bv)
  assert.deepEqual(seen, [['view', ['first']], ['nav', ['first']], ['view', ['second']], ['nav', ['second']], ['playurl', ['second']]])
})

test('退出截断文件读取与匿名签发；新签发遵守 Max-Age 且不落盘', async t => {
  const cookiesFile = join(root, 'in-flight')
  await writeFile(cookiesFile, row('.bilibili.com', 'old'))
  const loading = prepare({ cookiesFile, proxy: 'proxy.invalid' })
  clearCredentials()
  await assert.rejects(loading, /登录状态/)
  assert.equal(bili.hasCookie(), false)
  assert.ok(!bili.getProxy())
  await rm(TTWID_FILE, { force: true })
  let now = Date.now(), count = 0
  t.mock.method(Date, 'now', () => now)
  const started = Promise.withResolvers(), late = Promise.withResolvers()
  const seen = []
  globalThis.fetch = async (url, { headers, redirect }) => {
    assert.equal(redirect, 'error')
    if (new URL(url).hostname === 'ttwid.bytedance.com') {
      const n = ++count
      if (n === 1) { started.resolve(); await late.promise }
      return new Response('', { headers: { 'Set-Cookie': `ttwid=visitor${n}; Max-Age=1; Secure` } })
    }
    seen.push(new Headers(headers).get('cookie') === `ttwid=visitor${count}`)
    return gallery()
  }
  const stale = douyinProbe(note)
  await started.promise
  clearCredentials()
  late.resolve()
  await assert.rejects(stale)
  await douyinProbe(note)
  await douyinProbe(note)
  now += 2000
  await douyinProbe(note)
  assert.deepEqual(seen, [true, true, true])
  assert.equal(count, 3)
  await assert.rejects(readFile(TTWID_FILE), { code: 'ENOENT' })
})

test('curl 凭据和签名 URL 经标准输入传递，不进命令行或错误信息', async t => {
  const proxy = 'http://user:fixture@proxy.invalid', url = 'https://image.invalid/art?sig=fixture'
  let stdin = '', args
  const mock = t.mock.method(childProcess, 'spawn', (_, argv) => {
    args = argv
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    child.stdin.on('data', c => { stdin += c })
    setImmediate(() => { child.stderr.end(proxy); child.emit('close', 1) })
    return child
  })
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  bili.setProxy(proxy)
  await assert.rejects(bili.fetchBytes(url), e => !e.message.includes('fixture'))
  assert.ok(!args.join(' ').includes('fixture'))
  assert.ok(stdin.includes(proxy) && stdin.includes(url))
  bili.setProxy(proxy + '\nurl = bad')
  await assert.rejects(bili.fetchBytes(url))
  assert.equal(mock.mock.callCount(), 1)
})

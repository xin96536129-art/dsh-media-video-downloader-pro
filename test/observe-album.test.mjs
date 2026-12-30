import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const temp = await mkdtemp(join(tmpdir(), 'vlens-album-'))
Object.assign(process.env, { DSH_HOME: join(temp, 'home'), VLENS_WORK_DIR: join(temp, 'work') })
const original = globalThis.fetch
globalThis.fetch = async () => assert.fail('unexpected network request')
after(async () => {
  globalThis.fetch = original
  await rm(temp, { recursive: true, force: true, maxRetries: 3 })
})
const { planAlbum } = await import('../lib/observe/album.mjs')

const id = 'a'.repeat(24), article = 'https://www.xiaohongshu.com/explore/' + id
const host = 'https://sns-webpic-qc.xhscdn.com/', sig = randomUUID()
const key = n => `1040fixture0000000${n}`
function photo(n) {
  const url = host + key(n)
  const urlDefault = `${url}!nd_dft_wgth_webp_3?sig=${sig}`, urlPre = `${url}!nd_prv_wgth_webp_3`
  return { fileId: key(n), width: 1080, height: 1440, livePhoto: false, urlDefault, urlPre,
    infoList: [{ imageScene: 'WB_PRV', url: urlPre }, { imageScene: 'WB_DFT', url: urlDefault }] }
}
function note() {
  return { noteId: id, type: 'normal', user: { nickname: 'fixture' }, title: 'test', time: 1700000000000,
    desc: 'undefined："原文" }\\\n'.repeat(500) + '末尾：实际取消。', imageList: [1, 2, 1, 4, 5, 6].map(photo) }
}
function html(data, mobile = false) {
  const state = mobile ? { noteData: { data: { noteData: data } } }
    : { note: { noteDetailMap: { other: { note: { desc: 'unrelated' } }, [id]: { note: data } } } }
  return `<script>window.__INITIAL_STATE__ = ${JSON.stringify(state).replace(/}$/, ',"unused":undefined}')};</script>`
}
const page = body => new Response(body, { headers: { 'content-type': 'text/html; charset=UTF-8' } })
const headers = { 'content-length': '3', 'content-type': 'image/webp', etag: '"version-1"' }
function fixture(data = note(), reply) {
  const calls = []
  const fetchImpl = async (address, init) => {
    const url = new URL(address), method = init.method || 'GET'
    calls.push({ url, ...init, method, headers: new Headers(init.headers) })
    if (url.href === article) return page(html(data))
    if (!url.href.startsWith(host)) throw new Error('unexpected destination')
    return reply?.(calls.at(-1)) ?? new Response(method === 'HEAD' ? null : 'img', { headers })
  }
  return { calls, run: signal => planAlbum(article, { fetchImpl, signal, config: { cookieText: sig } }) }
}

test('XHS detail, not the feed: whole text, original order with repeats, no preview or first-image cover', async () => {
  const data = note(), { calls, run } = fixture(data)
  const plan = await run()
  assert.equal(plan.platform, 'xhs')
  assert.equal(plan.sourceId, id)
  assert.equal(plan.body, data.desc)
  assert.equal(plan.title, data.title)
  assert.equal(plan.author, 'fixture')
  assert.equal(plan.published, '2023-11-14T22:13:20.000Z')
  assert.equal(plan.cover, undefined)
  assert.ok(plan.version && ![sig, host, 'xsec_token'].some(s => JSON.stringify(plan).includes(s)))
  assert.ok(calls.slice(1).every(c => c.method === 'HEAD'))
  assert.equal(plan.items.length, 6)
  for (const [i, item] of plan.items.entries()) {
    assert.equal(item.kind, 'image')
    assert.deepEqual([item.width, item.height, item.object.bytes], [1080, 1440, 3])
    assert.ok(item.quality && !item.duration && !item.audio)
    const res = await item.object.open()
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'img')
    assert.ok(calls.at(-1).url.href === data.imageList[i].urlDefault)
    assert.equal(calls.at(-1).headers.get('if-match'), headers.etag)
  }
  assert.ok(calls.every(c => ['manual', 'error'].includes(c.redirect) && !c.headers.has('cookie') && !c.headers.has('authorization')))
  assert.ok(calls.every(c => !c.url.href.includes('prv')))
  data.imageList.reverse()
  assert.notEqual((await run()).version, plan.version)
  data.imageList.reverse()
  data.desc += '改版'
  assert.notEqual((await run()).version, plan.version)
})

test('official short share: only the selected mobile note sees its redirect parameter; no browser, cookies or CDN redirects', async () => {
  const source = 'https://xhslink.com/o/abc123', seen = []
  const data = note()
  data.imageList = [{ width: 1080, height: 1440, fileId: key(2), url: host + key(2) + '!h5_1080jpg' }]
  const plan = await planAlbum(source, { fetchImpl: async (address, init) => {
    const url = new URL(address)
    seen.push({ url, ...init })
    if (url.href === source) return Response.redirect(`https://www.xiaohongshu.com/discovery/item/${id}?xsec_token=${sig}`)
    if (url.hostname === 'www.xiaohongshu.com') return page(html(data, true))
    return new Response(null, { headers: { ...headers, 'content-type': 'image/jpeg' } })
  } })
  assert.equal(plan.items.length, 1)
  assert.equal(seen.length, 3)
  assert.equal(seen[0].redirect, 'manual')
  assert.ok(seen[1].url.pathname.endsWith(id) && seen[1].url.searchParams.get('xsec_token') === sig)
  assert.ok(!JSON.stringify([seen[2], plan]).includes(sig))
  assert.ok(!new Headers(seen[2].headers).get('referer')?.includes(sig))
})

test('an explicit source beats display variants; preserve the original PNG bytes and validate CDN checksums while streaming', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQcGgAAAFkAOHHE8n2AAAAAElFTkSuQmCC', 'base64')
  const info = { 'content-type': 'image/png', 'content-length': String(png.length), 'content-md5': createHash('md5').update(png).digest('base64') }
  const originUrl = host + key(1)
  const data = { ...note(), imageList: [{ ...photo(1), width: 1, height: 1, originUrl }] }
  let damage = false
  const { calls, run } = fixture(data, c => new Response(c.method === 'HEAD' ? null : damage ? Buffer.alloc(png.length) : png, { headers: info }))
  const item = (await run()).items[0]
  assert.equal(item.object.bytes, png.length)
  assert.deepEqual(Buffer.from(await (await item.object.open()).arrayBuffer()), png)
  damage = true
  await assert.rejects((await item.object.open()).arrayBuffer(), { code: 'INTEGRITY_FAILED', item: 1 })
  assert.ok(calls.slice(1).every(c => c.url.href === originUrl))
})

test('an independently supplied cover is optional; it neither consumes a slot nor replaces a failed image', async () => {
  const data = { ...note(), cover: photo(9) }
  const { run, calls } = fixture(data)
  const plan = await run()
  assert.equal(plan.items.length, data.imageList.length)
  assert.equal(await (await plan.cover.open()).text(), 'img')
  assert.ok(calls.at(-1).url.href === data.cover.urlDefault)
  const { run: denied } = fixture(data, c => c.url.href.includes(key(9)) ? new Response(null, { status: 403 }) : null)
  const limited = await denied()
  assert.equal(limited.cover, undefined)
  assert.ok(limited.missing.includes('cover:restricted'))
  assert.equal(limited.items.length, plan.items.length)
})

test('XHS nested access: one protected detail or origin blocks the whole order before the first image, including aliases', async () => {
  for (const edit of [p => { delete p.urlDefault; p.infoList[1].isRestricted = true },
    p => { p.infoList[1].isPreview = true }, p => { p.infoList.push({ ...p.infoList[1], is_drm: 1 }) },
    p => { p.infoList.push({ imageScene:'WB_ORIGIN', url:host + key(5), needLogin:true }) },
    p => { p.infoList[0].is_restricted = true; p.infoList[0].url = p.urlDefault }]) {
    const data = note()
    edit(data.imageList[4])
    const { calls, run } = fixture(data)
    await assert.rejects(run(), e => e.code === 'SOURCE_RESTRICTED' && !e.message.includes(sig))
    assert.deepEqual(calls.map(c => c.url.href), [article])
    assert.equal(calls[0].credentials, 'omit')
    assert.ok(!calls[0].headers.has('cookie'))
  }
})

test('XHS nested access: preview siblings never displace the original; protected independent covers are optional', async () => {
  for (const edit of [p => { p.infoList[1].isRestricted = true }, p => { p.isDrm = true }]) {
    const data = { ...note(), cover:photo(9) }
    edit(data.cover)
    data.imageList[4].infoList[0].isPreview = true
    const { calls, run } = fixture(data), plan = await run()
    assert.equal(plan.items.length, 6)
    assert.ok(!plan.cover && plan.missing.includes('cover:restricted'))
    assert.ok(calls.slice(1).every(c => !c.url.href.includes(key(9)) && !c.url.href.includes('prv')))
  }
})

test('missing slot 5, count disagreement, incomplete article and mixed/live media reject the whole work before any image request', async () => {
  for (const change of [d => { d.imageList[4] = null }, d => { d.imageList[4].urlDefault = ''; d.imageList[4].infoList.pop() },
    d => { d.imageList[4].livePhoto = true }, d => { d.imageList[4].stream = { h264: [{}] } },
    d => { d.imageList.forEach((p, i) => { p.index = i === 4 ? 5 : i }) },
    d => { d.imageList[4].video = { media: {} } }]) {
    const data = note()
    change(data)
    const { run, calls } = fixture(data)
    await assert.rejects(run(), { item: 5 })
    assert.equal(calls.length, 1)
  }
  for (const patch of [{ imageCount: 7 }, { desc: null }, { descTruncated: true }, { hasMore: true },
    { hasMoreImages: true }, { hasVideo: true }, { video: { media: {} } }, { audio: { url: host } }, { type: 'video' }, { descLength: 500000 },
    { isPrivate: true }, { noteId: 'b'.repeat(24) }, { imageList: [] }, { fullDesc: 'more' }, { nextCursor: '2' }]) {
    const { run, calls } = fixture({ ...note(), ...patch })
    await assert.rejects(run(), err => /^[A-Z_]+$/.test(err.code))
    assert.equal(calls.length, 1)
  }
})

test('unverified detail variants and unsafe CDN identities never turn into a guessed template or an alternate image', async () => {
  for (const image of [
    { ...photo(1), infoList: [{ imageScene: 'UNKNOWN', url: photo(2).urlDefault }] },
    { ...photo(1), imageScene: 'WB_PRV' }, { ...photo(1), isSuperResolution: true },
    { ...photo(1), urlDefault: photo(2).urlDefault }, { ...photo(1), width: 0 },
    { ...photo(1), originUrl: host + key(1) + '?%77=32' }, { ...photo(1), originUrl: host + key(2) },
    ...[photo(1).urlPre, host + key(1) + '!h5_720jpg', 'http://sns-img-qc.xhscdn.com/x', host.replace('.com', '.com.invalid'),
      'https://127.0.0.1/x', 'https://name@' + new URL(host).host + '/a', 'https://sns-img-qc.xhscdn.com:1234/p'].map(urlDefault => ({
      ...photo(1), infoList: [], urlDefault,
    })),
  ]) {
    const data = note()
    data.imageList[4] = image
    const { calls, run } = fixture(data)
    await assert.rejects(run(), { item: 5 })
    assert.equal(calls.length, 1)
  }
})

test('public inputs only, fail closed on external redirects, access gates, malformed or oversized metadata', async () => {
  let requests = 0
  const fetchImpl = async () => { requests++; return Response.redirect('https://elsewhere.invalid/') }
  for (const url of ['http://xhslink.com/a/12345', article + '?xsec_token=' + sig, article + '#fragment',
    article.replace('www.', 'user@www.'), article.replace('.com/', '.com.invalid/'), 'https://xhslink.com/a/extra/redirect']) {
    await assert.rejects(planAlbum(url, { fetchImpl }))
  }
  assert.equal(requests, 0)
  await assert.rejects(planAlbum('https://xhslink.com/a/test', { fetchImpl }))
  assert.equal(requests, 1)
  for (const response of [new Response(null, { status: 403 }), page('<script>window.__INITIAL_STATE__={}</script>'),
    new Response(html(note()), { headers: { 'content-type': 'text/html', 'content-length': '3', 'content-encoding': 'identity' } }),
    page(html(note()) + html(note())), page(html(note()).slice(0, -9)), page('x'.repeat(5 * 1024 * 1024) + html(note()))]) {
    await assert.rejects(planAlbum(article, { fetchImpl: async () => response }), err => /^[A-Z_]+$/.test(err.code))
  }
})

test('version and length pinning: no redirects, range responses, replaced ETags, compressed media, access retry or lower variant', async () => {
  for (const init of [{ status: 206 }, { status: 403 }, { status: 302 }, { status: 412 },
    ...[{ 'content-range': 'bytes 0-2/9' }, { 'content-length': '5' }, { 'content-length': '3e0' }, { etag: '"version-2"' },
      { 'content-encoding': 'gzip' }, { 'content-type': 'text/html' }].map(h => ({ headers: { ...headers, ...h } }))]) {
    const { calls, run } = fixture(note(), c => c.method === 'GET' ? new Response('img', init) : null)
    const plan = await run(), before = calls.length
    await assert.rejects(plan.items[4].object.open(), { item: 5 })
    assert.equal(calls.length, before + 1)
  }
  const { run } = fixture(note(), c => c.url.href.includes(key(5)) ? new Response(null, { status: 403 }) : null)
  await assert.rejects(run(), { code: 'SOURCE_RESTRICTED', item: 5 })
})

test('one complete GET from a selected image URL does not require a strong HTTP validator', async () => {
  const data = note(), noTag = { 'content-type': 'image/webp', 'content-length': '3' }
  const { run } = fixture(data, c => new Response(c.method === 'HEAD' ? null : 'img', { headers: noTag }))
  const plan = await run()
  assert.equal(await (await plan.items[0].object.open()).text(), 'img')
  delete data.imageList[4].fileId
  assert.equal(await (await (await run()).items[4].object.open()).text(), 'img')
  const { run: probe } = fixture(note(), c => c.method === 'HEAD' ? new Response(null, { status: 405 }) :
    c.headers.has('range') ? new Response('i', { status: 206, headers: { ...noTag, 'content-length': '1', 'content-range': 'bytes 0-0/3' } })
      : new Response('img', { headers: noTag }))
  const resource = (await probe()).items[0].object
  assert.equal(resource.bytes, 3)
  assert.equal(await (await resource.open()).text(), 'img')
})

test('cancellation and raw network failures do not expose transport secrets', async () => {
  const controller = new AbortController()
  const { calls, run } = fixture()
  const plan = await run(controller.signal), count = calls.length
  controller.abort(new Error(sig))
  await assert.rejects(plan.items[0].object.open(), e => !e.message.includes(sig))
  await assert.rejects(run(controller.signal), e => !e.message.includes(sig))
  assert.equal(calls.length, count)
  await assert.rejects(planAlbum(article, { fetchImpl: async () => { throw Object.assign(new Error(sig), { code: sig }) } }),
    e => ![e.message, e.code, e.stack].some(value => value?.includes(sig)))
})

import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, root, sha } from './observe-harness.mjs'

after(cleanup)
const { pin } = await import('../lib/sources/transport.mjs')
const { resolvePlan, ingest } = await import('../lib/observe/ingest.mjs')
const { normalize, startXhsDownload } = await import('../lib/engines/xhs.mjs')
const url = 'https://sns-video-bd.xhscdn.com/card.mp4'
const signal = new AbortController().signal
const meta = { 'content-type': 'video/mp4', 'content-length': '4', etag: '"pinned"' }
const full = { ...meta, 'content-range': 'bytes 0-3/4' }

function fixture(responses, calls) {
  return { signal, allowed: name => name === new URL(url).hostname, async fetchImpl(target, opts) {
    assert.equal(target, url)
    assert.equal(opts.credentials, 'omit')
    assert.equal(opts.redirect, 'manual')
    calls.push([opts.method, opts.headers.Range, opts.headers['If-Match'], opts.headers['Accept-Encoding']])
    return responses.shift()
  } }
}

test('whole 206 after a strong pin uses the same edition and one conditional GET, with or without Content-Length', async () => {
  let version
  for (const viaRange of [false, true]) {
    const calls = [], headers = new Headers(full)
    if (viaRange) {
      headers.delete('content-length')
      headers.set('transfer-encoding', 'chunked')
    }
    const probe = viaRange ? [new Response(null, { status: 405 }), new Response('a', { status: 206,
      headers: { ...meta, 'content-length': '1', 'content-range': 'bytes 0-0/4' } })] : [new Response(null, { headers: meta })]
    const object = await pin(fixture([...probe, new Response('abcd', { status: 206, headers })], calls), url, 'video', 4)
    version ??= object.version
    assert.equal(object.version, version)
    const res = await object.open(signal)
    assert.equal(res.status, 200)
    assert.ok(!res.headers.has('content-range') && !res.headers.has('transfer-encoding'))
    assert.equal(res.headers.get('content-length'), '4')
    assert.equal(await new Response(res.body).text(), 'abcd')
    assert.deepEqual(calls, [['HEAD', undefined, undefined, 'identity'],
      ...(viaRange ? [['GET', 'bytes=0-0', undefined, 'identity']] : []), ['GET', undefined, meta.etag, 'identity']])
  }
})

test('a complete-looking range cannot authorize metadata, change the pinned entity, combine encodings or excuse a range on 200', async () => {
  const invalid = { code: 'INTEGRITY_FAILED' }
  await assert.rejects(pin(fixture([new Response(null, { status: 206, headers: full })], []), url, 'video'), invalid)
  await assert.rejects(pin(fixture([new Response(null, { status: 501 }), new Response('abcd', { status: 206, headers: full })], []), url, 'video'), invalid)
  const failed = [
    [200, full], [412, meta, 'VERSION_CHANGED'],
    [206, { ...full, etag: '"other"' }, 'VERSION_CHANGED'], [206, { ...full, 'content-type': 'video/webm' }, 'VERSION_CHANGED'],
    [206, { ...full, 'content-length': '5', 'content-range': 'bytes 0-4/5' }, 'VERSION_CHANGED'],
    ...[null, 'bytes 1-3/4', 'bytes 0-2/4', 'bytes 0-3/*', 'bytes 0-3/4, bytes 0-3/4', 'bytes 0-9007199254740991/9007199254740992']
      .map(value => [206, { ...full, 'content-range': value }]),
    ...[{ etag: null }, { etag: 'W/"pinned"' }, { etag: '"pinned", "other"' }, { 'content-length': '3' },
      { 'content-length': '4e0' }, { 'content-length': '4, 4' }, { 'content-encoding': 'identity, gzip' }, { 'content-encoding': '' },
      { 'transfer-encoding': 'chunked' }, { 'content-length': null, 'transfer-encoding': 'gzip, chunked' },
      { 'content-type': 'audio/mp4' }, { 'content-type': 'video/mp4; charset=utf-8, text/html' }]
      .map(change => [206, { ...full, ...change }]),
  ]
  for (const [status, values, code = invalid.code] of failed) {
    const headers = Object.entries(values).filter(([, value]) => value !== null), calls = []
    let canceled = false
    const body = new ReadableStream({ cancel() { canceled = true } })
    const object = await pin(fixture([new Response(null, { headers: meta }), new Response(body, { status, headers })], calls), url, 'video')
    await assert.rejects(object.open(signal), { code })
    assert.ok(canceled)
    assert.equal(calls.length, 2)
  }
})

const tools = ['ffmpeg','ffprobe'].every(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status === 0)
test('exact native video save and pinned observation read identical original bytes; no lower tier on a short body',
  { skip: !tools && 'requires FFmpeg and ffprobe' }, async t => {
    const path = join(root, 'card.mp4'), id = 'a'.repeat(24)
    execFileSync('ffmpeg', ['-v','error','-nostdin','-f','lavfi','-i','smptebars=size=160x90:rate=6:duration=1',
      '-an','-c:v','mpeg4','-bf','0',path], { windowsHide: true, timeout: 20000 })
    const card = await readFile(path), size = card.length
    const note = { noteId: id, type: 'video', title: 'card', hasAudio: false,
      video: { consumer: { originVideoKey: 'card.mp4' }, capa: { duration: 1 }, media: { stream: { h264: [
        { width: 80, height: 44, masterUrl: 'https://sns-video-bd.xhscdn.com/lower.mp4' }] } } } }
    const html = `<script>window.__INITIAL_STATE__=${JSON.stringify({ noteData: { data: { noteData: note } } })};</script>`
    const source = `https://www.xiaohongshu.com/discovery/item/${id}`, calls = []
    let short = false
    t.mock.method(globalThis, 'fetch', async (target, opts) => {
      if (target === source) return new Response(html, { headers: { 'content-type': 'text/html' } })
      calls.push([target, opts.method ?? 'GET'])
      assert.equal(target, url)
      const headers = { ...meta, 'content-length': String(size) }
      if (opts.method === 'HEAD') return new Response(null, { headers })
      return new Response(short ? card.subarray(0, -1) : card, { status: 206,
        headers: { ...headers, 'content-range': `bytes 0-${size - 1}/${size}` } })
    })
    const done = Promise.withResolvers()
    await startXhsDownload({ pick: { videoId: 'xhs:origin' }, outDir: join(root, 'saved') }, {
      info: normalize(note, id), onUpdate: job => { if (job.status !== 'running') done.resolve(job) },
    })
    const job = await done.promise
    assert.equal(job.status, 'done')
    const saved = await readFile(job.items[0].file)
    assert.deepEqual(saved, card)
    async function acquire(name) {
      const dir = join(root, name)
      await mkdir(dir)
      const prepared = await resolvePlan(source, { signal })
      assert.equal(prepared.plan.items[0].id, 'xhs:origin')
      return ingest(prepared, { signal, dir, progress() {}, reserve() {}, checkpoint() {}, holdIndex: () => () => {} },
        { ff: 'ffmpeg', ffprobe: 'ffprobe' })
    }
    const { items: [item] } = await acquire('whole')
    assert.equal(item.main.hash, sha(saved))
    assert.deepEqual(await readFile(item.main.file), saved)
    assert.deepEqual([item.analysis.video.decoded, item.analysis.video.pairs], [6, 5])
    short = true
    await assert.rejects(acquire('short'), { code: 'INTEGRITY_FAILED' })
    assert.deepEqual(calls, ['GET','HEAD','GET','HEAD','GET'].map(m => [url, m]))
    assert.deepEqual(await readFile(job.items[0].file), saved)
  })

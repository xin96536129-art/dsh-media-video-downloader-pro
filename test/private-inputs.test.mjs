import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'vlens-private-inputs-'))
Object.assign(process.env, { DSH_HOME: root, VLENS_WORK_DIR: join(root, 'work'), VLENS_NO_AUTOPRUNE: '1' })
after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
const { mediaInput } = await import('../lib/media.mjs')
const { withPrivateInputs } = await import('../lib/private-inputs.mjs')
const { run } = await import('../lib/runtime.mjs')
const local = globalThis.fetch
const a = randomUUID(), b = randomUUID(), signed = randomUUID()
const video = 'https://movie.invalid/play?sig=' + signed, audio = 'https://music.invalid/track'
const cfg = { cookieText: `movie.invalid\tFALSE\t/play\tTRUE\t0\tfirst\t${a}\nmusic.invalid\tFALSE\t/\tTRUE\t0\tsecond\t${b}` }
const vi = await mediaInput(video, video, cfg), ai = await mediaInput(audio, '', cfg)

test('one child, two private inputs: isolated headers, redirects, ranges, disposal and no secrets in argv', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url.hostname, init.headers])
    if (url.hostname === 'music.invalid') return Response.redirect('https://elsewhere.invalid/track')
    return new Response('ok', { status: 206, headers: { 'content-range': 'bytes 0-1/2', 'set-cookie': 'fixture' } })
  })
  let active
  await withPrivateInputs([...vi, '-ss', '0', '-i', video, ...ai, '-i', audio, 'out'], async args => {
    assert.ok(args.every(x => typeof x === 'string' && ![a, b, signed].some(secret => x.includes(secret))))
    const [first, second] = args.filter(url => url.startsWith('http:'))
    active = first
    assert.notEqual(first, second)
    for (const url of [first, second]) {
      const res = await local(url, { headers: { Range: 'bytes=0-1' } })
      assert.equal(await res.text(), 'ok')
      assert.equal(res.status, 206)
      assert.ok(!res.headers.get('set-cookie'))
    }
    assert.equal((await local(new URL('/unknown', first))).status, 404)
    assert.equal((await local(first, { headers: { origin: 'https://example.invalid' } })).status, 404)
    assert.equal(calls.length, 3)
    assert.ok(calls[0][1].cookie === 'first=' + a && calls[1][1].cookie === 'second=' + b)
    assert.ok(!calls[2][1].cookie && !calls[2][1].referer && calls.every(([, h]) => h.range === 'bytes=0-1'))
  })
  await assert.rejects(local(active))
  await assert.rejects(withPrivateInputs([...vi, video], async args => { active = args.at(-1); throw Error('aborted') }), /aborted/)
  await assert.rejects(local(active))
})

test('real FFmpeg and ffprobe can read an authenticated synthetic stream without external access', async t => {
  if (['ffmpeg', 'ffprobe'].some(exe => spawnSync(exe, ['-version']).error?.code === 'ENOENT')) return t.skip('media tools absent')
  const file = join(root, 'clip.mp4')
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=96x64:d=1', '-c:v', 'mpeg4', '-movflags', '+faststart', file])
  const body = await readFile(file)
  let served = 0
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    if (url.href !== video || headers.cookie !== 'first=' + a) return new Response('', { status: 403 })
    ++served
    const start = Number(/bytes=(\d+)-/.exec(headers.range)?.[1] || 0)
    return new Response(body.subarray(start), { status: 206, headers: {
      'content-range': `bytes ${start}-${body.length - 1}/${body.length}`, 'content-length': body.length - start,
      'content-type': 'video/mp4', 'accept-ranges': 'bytes',
    } })
  })
  const info = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=width', ...vi, video], 12000)
  assert.ok(info.code === 0 && info.stdout.includes('width=96'))
  const out = await run('ffmpeg', ['-nostdin', '-v', 'error', ...vi, '-ss', '0.1', '-i', video, '-frames:v', '1', '-f', 'null', '-'], 12000)
  assert.equal(out.code, 0)
  assert.ok(served >= 2)
})

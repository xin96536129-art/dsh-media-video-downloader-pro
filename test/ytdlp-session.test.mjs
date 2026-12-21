import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const url = 'https://video.example.test/watch'
const proxy = "http://reader:p'ass@invalid.test:1234"
const cookieText = [
  '# Netscape HTTP Cookie File', '# comment-not-for-child',
  '#HttpOnly_.example.test\tTRUE\t/\tTRUE\t0\tallowed\tfixture-value',
  'video.example.test\tFALSE\t/api\tTRUE\t0\tapi\tother-path',
  'example.test\tFALSE\t/\tTRUE\t0\thost\tprivate',
  '.example.test\tTRUE\t/\tTRUE\t1\texpired\tprivate',
  '.other.test\tTRUE\t/\tTRUE\t0\tother\tprivate',
  '.youtube.com\tTRUE\t/\tTRUE\t0\talias\tshort-link', '',
].join('\n')

function checkJar(text) {
  assert.ok(text.includes('#HttpOnly_.example.test\tTRUE\t/\tTRUE\t0\tallowed\tfixture-value'))
  assert.ok(text.includes('video.example.test\tFALSE\t/api\tTRUE\t0\tapi\tother-path'))
  assert.ok(!/private|comment-not-for-child|short-link/.test(text))
}

// Stand in for a standalone binary that always rewrites its --cookies file.
async function fixture(mode, args) {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  assert.ok(input === `--proxy 'http://reader:p'\\''ass@invalid.test:1234'\n`)
  assert.ok(args.includes('--config-locations') && args.includes('--cookies'))
  const file = args[args.indexOf('--cookies') + 1]
  checkJar(await readFile(file, 'utf8'))
  if (process.platform !== 'win32') {
    assert.equal((await stat(dirname(file))).mode & 0o777, 0o700)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  }
  await writeFile(file, 'changed by child')
  if (mode === 'error') {
    console.error(`ERROR: HTTP Error 403 ${proxy} fixture-value`)
    process.exitCode = 1
  } else if (mode === 'cancel') {
    console.log('VLENS_BYTES ["video",1,2]')
    setTimeout(() => { process.exitCode = 1 }, 5000)
  } else if (mode === 'download') {
    const out = join(args[args.indexOf('-P') + 1], 'video.mp4')
    await writeFile(out, 'done')
    console.log('VLENS_FILE ' + JSON.stringify(out))
  } else console.log('ok')
}

async function verify() {
  const root = await mkdtemp(join(tmpdir(), 'vlens-session-'))
  Object.assign(process.env, { DSH_HOME: join(root, 'dsh'), VLENS_WORK_DIR: join(root, 'work'),
    TMP: root, TEMP: root, TMPDIR: root, HOME: root, USERPROFILE: root, PYTHONNOUSERSITE: '1' })
  try {
    const { runYtdlp, ytdlpRuntime, ytdlpInvocation, persistSettings, resolveYtdlp } = await import('../lib/runtime.mjs')
    const { withYtdlpSession } = await import('../lib/ytdlp-session.mjs')
    const { transferYtdlp } = await import('../lib/engines/ytdlp-transfer.mjs')
    const cookiesFile = join(root, 'original.txt')
    await writeFile(cookiesFile, cookieText)
    const paths = new Set()
    const checkClean = async () => {
      assert.ok(await readFile(cookiesFile, 'utf8') === cookieText)
      assert.ok([...paths].every(file => !existsSync(dirname(file))))
      assert.ok(!(await readdir(root)).some(path => path.startsWith('vlens-private-')))
    }
    const inspect = (resolved, args, session) => {
      const inv = ytdlpInvocation(resolved, args, session)
      assert.ok(!inv.args.some(arg => arg.includes(cookiesFile) || arg.includes("p'ass") || arg.includes('fixture-value')))
      if (args.includes('--cookies')) {
        const path = args[args.indexOf('--cookies') + 1]
        assert.ok(!paths.has(path))
        paths.add(path)
      }
      return inv
    }
    // Optional real vendor parser and cookie jar. Replace download *before* any
    // dispatch: no DNS, website, account, or external browser involved.
    if (process.env.VLENS_TEST_YTDLP === '1') {
      const python = await resolveYtdlp()
      assert.equal(python.kind, 'module')
      const offline = `import yt_dlp
def check(self, urls):
    assert self.params['proxy'].count(chr(39)) == 1
    assert len(self.cookiejar) == 2 and self.cookiejar.get_cookie_header(urls[0]).startswith('allowed=')
    print('ok')
    return 0
yt_dlp.YoutubeDL.download = check\n`
      for (const kind of ['module', 'binary']) {
        const runtime = { resolved: { ...python, kind }, auth: { cookiesFile, proxy }, base: ['--no-plugin-dirs', '--no-cache-dir'],
          invoke(...params) {
            const inv = inspect(...params)
            if (kind === 'module') inv.args[2] = offline + inv.args[2]
            else inv.args.unshift('-B', '-c', offline + 'yt_dlp.main()')
            return inv
          } }
        const r = await runYtdlp(runtime, url, ['--dump-single-json'], 30000)
        assert.ok(r.code === 0 && r.stdout.trim() === 'ok')
        await checkClean()
      }
    }

    await persistSettings({ ytdlpPath: process.execPath })
    const runtime = await ytdlpRuntime({ cookiesFile, proxy })
    const module = { ...runtime, resolved: { kind: 'module' }, invoke: inspect }
    const build = (target, auth) => withYtdlpSession({ ...module, auth }, target, [], null, inv => inv)
    for (const auth of [{ cookiesFile, proxy }, { cookieText, proxy }]) {
      const inv = await build(url, auth)
      const input = JSON.parse(inv.input)
      assert.ok(!inv.args.includes('--cookies') && !inv.args.includes('--proxy') && input.proxy === proxy)
      checkJar(input.cookies)
    }
    assert.ok((await build('https://youtu.be/clip', { cookieText })).input.includes('short-link'))
    assert.ok(!(await build('https://youtu.be.invalid.test/?v=youtu.be', { cookieText })).input)
    assert.ok((await build(url, { cookiesFromBrowser: 'firefox' })).args.includes('--cookies-from-browser'))
    const stale = await build(url, { cookiesFile: cookiesFile + '.missing', cookiesFromBrowser: 'firefox' })
    assert.ok(!stale.args.includes('--cookies-from-browser') && !stale.input)
    await checkClean()

    const child = mode => (...params) => {
      const inv = inspect(...params)
      inv.args.unshift(fileURLToPath(import.meta.url), 'fixture', mode)
      return inv
    }
    const probe = (mode, timeout = 10000) => runYtdlp({ ...runtime, invoke: child(mode) }, url, ['--dump-single-json'], timeout)
    assert.equal((await probe('probe')).stdout.trim(), 'ok')
    assert.equal((await probe('error')).stderr, 'HTTP Error 403')
    assert.equal((await probe('cancel', 100)).code, -9)
    await checkClean()
    for (const mode of ['cancel', 'error', 'missing', 'download']) {
      const controller = new AbortController()
      const part = {}
      if (mode === 'cancel') Object.defineProperty(part, 'received', { set() { controller.abort() } })
      const task = transferYtdlp({ ...runtime, auth: { cookieText, proxy }, invoke: child(mode), url,
        resolved: mode === 'missing' ? { kind: 'binary', path: join(root, 'missing') } : runtime.resolved,
        video: { id: 'video', merge: false }, item: { parts: [part] }, dir: root, signal: controller.signal })
      if (mode === 'download') {
        await task
        assert.equal(await readFile(join(root, 'video.mp4'), 'utf8'), 'done')
      } else {
        const expected = { cancel: /已取消/, error: /HTTP Error 403/, missing: /无法启动/ }[mode]
        await assert.rejects(task, e => expected.test(e.message) && !/fixture-value|p'ass/.test(e.message))
      }
      await checkClean()
    }
    console.log('✓ yt-dlp 隔离外部文件、内存粘贴、域名、代理管道和进程结束回收')
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
}

if (process.argv[2] === 'fixture') await fixture(process.argv[3], process.argv.slice(4))
else await verify()

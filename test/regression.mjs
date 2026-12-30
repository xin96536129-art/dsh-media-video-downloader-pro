/**
 * 离线回归测试：不联网、不启动 DSH、不读写真实 DSH_HOME 与真实下载目录。
 * 用法：node test/regression.mjs
 */
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, utimes } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseNetscapeCookies, cookieHeaderFromJar, stripCookiesForDomain } from '../lib/engines/cookies.mjs'
import { streamResponseToFile } from '../lib/engines/stream.mjs'

const root = await mkdtemp(join(tmpdir(), 'vlens-regression-'))
const home = join(root, 'home')
const stateDir = join(home, 'video-lens')
const downloads = join(root, 'downloads')
const cookiesFile = join(stateDir, 'cookies.txt')
// 不让 TTL 测试扫描操作系统共享的实际工作目录。
const testTmp = join(root, 'tmp')
await mkdir(testTmp, { recursive: true })
process.env.TEMP = testTmp
process.env.TMP = testTmp
process.env.VLENS_WORK_DIR = join(testTmp, 'dsh-video-lens')
process.env.VLENS_NO_AUTOPRUNE = '1'
const workRoot = process.env.VLENS_WORK_DIR
const workDir = join(workRoot, `vlens-regression-img-${process.pid}`)
const oldWorkDir = join(workRoot, `vlens-regression-old-${process.pid}`)
const orphanDir = join(workRoot, 'vlens-00000000-0000-4000-8000-000000000001')

await mkdir(stateDir, { recursive: true })
await mkdir(downloads, { recursive: true })
await writeFile(cookiesFile, '# Netscape HTTP Cookie File\n', 'utf8')
await writeFile(join(stateDir, 'config.json'), JSON.stringify({
  downloadDir: downloads, cookiesFile: '', proxy: '', minFrames: 6, maxFrames: 120,
  sheetCanvas: 1536, sheetCells: 9, jpegQuality: 3, workTtlHours: 24,
}, null, 2))
process.env.DSH_HOME = home
process.env.DSH_PROFILE = 'regression'

let failed = 0
let passed = 0
function ok(cond, message) {
  if (cond) { passed += 1; return }
  failed += 1
  console.error(`FAIL: ${message}`)
}
function eq(a, b, message) {
  ok(a === b, `${message}（实际 ${JSON.stringify(a)}，期望 ${JSON.stringify(b)}）`)
}
async function test(name, fn) {
  try { await fn() } catch (err) {
    failed += 1
    console.error(`FAIL: ${name} 抛错：${err?.stack || err}`)
  }
}

try {
  const mod = await import(new URL('../lib/index.js', import.meta.url).href)
  const bili = await import(new URL('../lib/engines/bili.mjs', import.meta.url).href)
  const acquire = await import(new URL('../lib/engines/acquire.mjs', import.meta.url).href)

  let toolDef = null
  let observer = null
  let routeHandler = null
  const ctx = {
    effect: (fn) => { try { fn() } catch { /* ignore */ } },
    tools: { register: (def) => { if (def.name === 'video_observe') observer = def; else toolDef = def; return () => {} } },
    get: (name) => (name === 'webServer' ? { register: (def) => { routeHandler = def; return () => {} } } : undefined),
  }
  mod.apply(ctx)
  ok(Boolean(toolDef), '工具注册成功')
  ok(Boolean(routeHandler), 'HTTP 路由注册成功')
  ok(workRoot.startsWith(root), 'WORK_DIR 已隔离到本次临时根目录')

  const makeReq = (method, url, body) => {
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')]
    return { method, url, async* [Symbol.asyncIterator]() { for (const c of chunks) yield c } }
  }
  const makeRes = () => {
    const out = { statusCode: 200, headers: {}, body: null }
    return {
      set statusCode(v) { out.statusCode = v }, get statusCode() { return out.statusCode },
      setHeader: (k, v) => { out.headers[k.toLowerCase()] = v },
      end: (buf) => { out.body = buf }, _out: out,
    }
  }
  async function route(method, path, body) {
    const res = makeRes()
    await routeHandler.handler(makeReq(method, '/api/video-lens' + path, body), res,
      { principal: { kind: 'owner' }, signal: new AbortController().signal })
    const raw = res._out.body
    let data = raw
    if (String(res._out.headers['content-type'] || '').includes('json') && raw) {
      try { data = JSON.parse(raw.toString('utf8')) } catch { /* keep raw */ }
    }
    return { status: res._out.statusCode, data, raw, headers: res._out.headers }
  }
  async function settings(patch) { return route('POST', '/settings', patch) }
  async function tool(action, args, sessionId) {
    const exec = sessionId ? { agent: { session: { id: sessionId } } } : undefined
    return toolDef.execute({ action, ...args }, exec)
  }

  await test('工具 schema 与参数契约', async () => {
    eq(observer.parameters.properties.action.enum.join(','), 'open,read,search,list,release', '观察动作')
    ok(observer.parameters.properties.id.description.includes('实时可用资源'), '动态资源核验')
    eq((await observer.execute({ action: 'list' })).ok, false, '观察入口不接受无会话调用')
    for (const action of ['understand', 'zoom']) {
      const result = await route('POST', '/' + action, {})
      ok(!result.data.ok && result.data.message.includes('video_observe'), '旧面板不得另取素材')
    }
    eq(toolDef.name, 'video_lens', '工具名')
    eq(toolDef.presentCall({ action: 'probe' }).title, 'DSH-Video-downloader-lens-pro · 解析', '工具卡片标题')
    ok(toolDef.description.startsWith('DSH-Video-downloader-lens-pro：'), '工具描述使用产品名')
    const p = toolDef.parameters.properties
    for (const k of ['preset', 'mode', 'cover', 'audioId', 'startSec', 'endSec', 'maxFrames', 'jobId']) ok(k in p, `PARAMETERS 应包含 ${k}`)
    ok(!('keep' in p), '未接入的 keep 参数已移除')
    eq(toolDef.parameters.additionalProperties, false, 'additionalProperties=false')
    eq(p.action.enum.join(','), 'probe,understand,zoom,download,status,cancel,list,cleanup', 'actions')
  })

  await test('Netscape cookie：#HttpOnly_ / 域匹配 / 清理', async () => {
    const jar = [
      '# Netscape HTTP Cookie File',
      '#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tabc%2Cdef',
      '.bilibili.com\tTRUE\t/\tFALSE\t0\tbuvid3\txyz',
      '.example.com\tTRUE\t/\tFALSE\t0\ta\tb',
    ].join('\n')
    const rows = parseNetscapeCookies(jar)
    eq(rows.length, 3, '解析出 3 条 cookie（#HttpOnly_ 行不是注释）')
    eq(rows[0].httpOnly, true, 'HttpOnly 标记')
    eq(rows[0].domain, 'bilibili.com', 'domain 去前导点')
    const hdr = cookieHeaderFromJar(jar, 'www.bilibili.com')
    ok(hdr.includes('SESSDATA=abc%2Cdef') && hdr.includes('buvid3=xyz'), 'B 站 host 拿到两条 cookie')
    ok(!hdr.includes('a=b'), '不串其它域')
    const stripped = stripCookiesForDomain(jar, (d) => /(^|\.)bilibili\.com$/i.test(d))
    ok(!stripped.includes('SESSDATA') && !stripped.includes('buvid3'), 'B 站 cookie 被移除')
    ok(stripped.includes('example.com'), '其它域 cookie 保留')
  })

  await test('流式落盘：失败/取消保留旧成品；成功才原子替换；无 .part 残留', async () => {
    const target = join(root, 'keep.mp4')
    await writeFile(target, 'OLD-GOOD-VIDEO')
    let threw = false
    try { await streamResponseToFile(new Response('nope', { status: 404 }), target) } catch { threw = true }
    ok(threw, 'HTTP 404 应抛错')
    eq(await readFile(target, 'utf8'), 'OLD-GOOD-VIDEO', 'HTTP 失败保留旧文件')
    threw = false
    const broken = new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('HALF')); c.error(new Error('boom')) },
    }), { status: 200 })
    try { await streamResponseToFile(broken, target) } catch { threw = true }
    ok(threw, '流中断应抛错')
    eq(await readFile(target, 'utf8'), 'OLD-GOOD-VIDEO', '流中断保留旧文件')
    const good = new Response('NEW-FILE', { status: 200, headers: { 'content-length': '8' } })
    await streamResponseToFile(good, target)
    eq(await readFile(target, 'utf8'), 'NEW-FILE', '完整成功后替换旧文件')
    const leftovers = (await readdir(root)).filter((n) => n.includes('.part'))
    eq(leftovers.length, 0, '失败后不残留 .part 临时文件')
  })

  await test('重新下载失败/取消不删旧成品（xhs / douyin 引擎）', async () => {
    const xhs = await import(new URL('../lib/engines/xhs.mjs', import.meta.url).href)
    const douyin = await import(new URL('../lib/engines/douyin.mjs', import.meta.url).href)
    const origFetch = globalThis.fetch
    try {
      globalThis.fetch = async () => { throw new Error('offline-test') }
      const xdir = join(root, 'dl-xhs')
      await mkdir(xdir, { recursive: true })
      const target = join(xdir, '标题[note1].mp4')
      await writeFile(target, 'OLD-XHS-GOOD')
      const job = await xhs.startXhsDownload({ url: 'https://x.test/v', outDir: xdir, pick: { videoQn: 720 } }, {
        info: { title: '标题', noteId: 'note1', videos: [{ qn: 720, url: 'https://x.test/v.mp4', backups: [], label: 'H.264 720P' }], covers: [], images: [], up: { name: '', face: '' } },
      })
      for (let i = 0; i < 100; i += 1) {
        const cur = bili.listJobs().find((j) => j.id === job.id)
        if (cur && cur.status !== 'running') break
        await new Promise((r) => setTimeout(r, 20))
      }
      eq(await readFile(target, 'utf8'), 'OLD-XHS-GOOD', 'xhs 失败时旧视频保留')
      const st = bili.listJobs().find((j) => j.id === job.id)
      eq(st?.status, 'error', 'xhs 失败任务状态 error')
      const ddir = join(root, 'dl-douyin')
      await mkdir(ddir, { recursive: true })
      const dtarget = join(ddir, '标题[123456789012345].mp4')
      await writeFile(dtarget, 'OLD-DOUYIN-GOOD')
      const djob = await douyin.startDouyinDownload({ url: 'https://x.test/v', outDir: ddir, pick: { videoQn: 720 } }, {
        info: { title: '标题', awemeId: '123456789012345', videos: [{ qn: 720, url: 'https://x.test/v.mp4', backups: [], label: 'x' }], covers: [], images: [], up: { name: '', face: '' } },
      })
      for (let i = 0; i < 100; i += 1) {
        const cur = bili.listJobs().find((j) => j.id === djob.id)
        if (cur && cur.status !== 'running') break
        await new Promise((r) => setTimeout(r, 20))
      }
      eq(await readFile(dtarget, 'utf8'), 'OLD-DOUYIN-GOOD', 'douyin 失败时旧视频保留')
      const dst = bili.listJobs().find((j) => j.id === djob.id)
      eq(dst?.status, 'error', 'douyin 失败任务状态 error')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  await test('设置校验：空/相对目录、未知字段、越界数值、坏代理、缺失 cookie 文件', async () => {
    const cases = [
      [{ downloadDir: '' }, '保存目录'],
      [{ downloadDir: 'relative/dir' }, '绝对路径'],
      [{ unknownKey: 1 }, '未知设置项'],
      [{ sheetCells: 0 }, '宫格格数'],
      [{ minFrames: 200 }, '最小帧数'],
      [{ proxy: 'http://[::bad' }, '代理'],
      [{ cookiesFile: join(root, 'missing.txt') }, '不存在'],
      [{ downloadDir: 123 }, '必须是文本'],
    ]
    for (const [patch, needle] of cases) {
      const r = await settings(patch)
      eq(r.status, 400, `非法设置 ${JSON.stringify(patch)} 返回 400`)
      eq(r.data.ok, false, 'ok=false')
      ok(String(r.data.message || '').includes(needle), `错误信息含「${needle}」：${r.data.message}`)
    }
    const fileAsDir = join(root, 'file-as-dir')
    await writeFile(fileAsDir, 'x')
    const badDir = await settings({ downloadDir: fileAsDir })
    eq(badDir.status, 400, '已存在的文件不能当保存目录')
    ok(String(badDir.data.message || '').includes('不是文件夹'), '提示不是文件夹')
    const socks = await settings({ proxy: 'socks5h://127.0.0.1:1080' })
    eq(socks.status, 200, 'socks5h 代理可保存')
    await settings({ proxy: '' })
    const good = await settings({ downloadDir: downloads, sheetCells: 9, workTtlHours: 24 })
    eq(good.status, 200, '合法设置保存成功')
    ok(good.data.ok === true, 'ok=true')
    const saved = JSON.parse(await readFile(join(stateDir, 'config.json'), 'utf8'))
    eq(saved.downloadDir, downloads, 'config.json 写入 downloadDir')
  })

  await test('/image 本地文件：目录/越界拒绝、webp MIME、nosniff', async () => {
    await mkdir(workDir, { recursive: true })
    const webp = join(workDir, 'a.webp')
    await writeFile(webp, Buffer.from('webp-fake-bytes'))
    const r = await route('GET', '/image?p=' + encodeURIComponent(webp))
    eq(r.status, 200, '工作目录内图片 200')
    eq(r.headers['content-type'], 'image/webp', 'webp MIME 正确')
    eq(r.headers['x-content-type-options'], 'nosniff', 'nosniff')
    const dirR = await route('GET', '/image?p=' + encodeURIComponent(workDir))
    eq(dirR.status, 404, '目录不能当图片读')
    const outR = await route('GET', '/image?p=' + encodeURIComponent(cookiesFile))
    eq(outR.status, 404, '工作目录外文件 404')
    const remoteR = await route('GET', '/image?url=' + encodeURIComponent('https://example.com/x.png'))
    eq(remoteR.status, 404, '未注册远程图片 404')
  })

  await test('/open 越界/不存在路径返回 400', async () => {
    eq((await route('GET', '/open?p=' + encodeURIComponent(cookiesFile))).status, 405, 'GET 不触发文件管理器')
    const outside = await route('POST', '/open', { path: cookiesFile })
    eq(outside.status, 400, '允许范围外 400')
    const missing = await route('POST', '/open', { path: join(downloads, 'nope.mp4') })
    eq(missing.status, 400, '不存在文件 400')
    ok(String(missing.data.message || '').includes('不存在'), '提示路径不存在')
  })

  await test('/jobs 最新在前；/cancel 对无 controller 不抛错；全失败汇总', async () => {
    const oldJ = bili.createJob('old job', downloads)
    await new Promise((r) => setTimeout(r, 15))
    const ctl = new AbortController()
    const newJ = bili.createJob('new job', downloads, ctl)
    const jobsRes = await route('GET', '/jobs')
    eq(jobsRes.data.jobs[0].id, newJ.id, '/jobs 最新任务排在最前')
    eq(jobsRes.data.jobs[1].id, oldJ.id, '旧任务在后')
    const c1 = await route('POST', '/cancel', { id: newJ.id })
    eq(c1.data.ok, true, '有 controller 的 running 任务可取消')
    eq(ctl.signal.aborted, true, 'signal 已 abort')
    const c2 = await route('POST', '/cancel', { id: oldJ.id })
    eq(c2.status, 200, '无 controller 的旧任务 /cancel 不 500')
    eq(c2.data.ok, false, '无 controller 返回 ok=false')
    const c3 = await route('POST', '/cancel', { id: 'missing-id' })
    eq(c3.data.ok, false, '未知 id 返回 ok=false')

    const allBad = bili.createJob('all bad', downloads)
    allBad.items.push({ kind: 'image', label: 'a', status: 'error', error: 'e1', file: null, parts: [] })
    allBad.items.push({ kind: 'image', label: 'b', status: 'error', error: 'e2', file: null, parts: [] })
    bili.settleJob(allBad)
    eq(allBad.status, 'error', '全部条目失败 → job error')
    eq(allBad.error, 'e1', '带首个错误')
    const partial = bili.createJob('partial', downloads)
    partial.items.push({ kind: 'image', label: 'a', status: 'done', error: null, file: null, parts: [] })
    partial.items.push({ kind: 'image', label: 'b', status: 'error', error: 'e2', file: null, parts: [] })
    bili.settleJob(partial)
    eq(partial.status, 'done', '部分成功 → done')
    const empty = bili.createJob('empty', downloads)
    bili.settleJob(empty)
    eq(empty.status, 'error', '零条目 → error')
  })

  await test('会话隔离：tool exec.agent.session.id 决定 state 文件', async () => {
    const now = new Date().toISOString()
    await writeFile(join(stateDir, 'state-sess-A.json'), JSON.stringify({
      videos: { 'fake-1': { id: 'fake-1', title: '虚构记录', duration: 5, sheets: [], frames: [], createdAt: now, lastAccess: now } },
    }), 'utf8')
    const a = await tool('list', {}, 'sess-A')
    ok(a.ok && a.message.includes('fake-1') && !a.message.includes('虚构记录'), 'sess-A 只看到自己的清理标识')
    const b = await tool('list', {}, 'sess-B')
    ok(b.ok && !b.message.includes('fake-1'), 'sess-B 看不到 sess-A 的记录')
    const def = await tool('list', {})
    ok(def.ok && !def.message.includes('fake-1'), '无 exec 时不串入 sess-A')
  })

  await test('cookie：HttpOnly 生效；/logout 迁移旧版内部文件；缺失外部文件不复活', async () => {
    await writeFile(cookiesFile, '# Netscape HTTP Cookie File\n#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tdeadbeef\n.example.com\tTRUE\t/\tFALSE\t0\tfoo\tbar\n', 'utf8')
    eq((await settings({ cookiesFile })).status, 400, '不允许选择内部保留的缓存路径')
    const configPath = join(stateDir, 'config.json')
    const legacy = JSON.parse(await readFile(configPath, 'utf8'))
    await writeFile(configPath, JSON.stringify({ ...legacy, cookiesFile }))
    const { loadConfig } = await import('../lib/runtime.mjs')
    await acquire.prepare(await loadConfig())
    eq(bili.hasCookie(), true, 'prepare 读取 #HttpOnly_ SESSDATA')
    const out = await route('POST', '/logout', {})
    eq(out.data.ok, true, '/logout ok')
    const stored = await loadConfig()
    const after = stored.cookieText
    ok(!existsSync(cookiesFile) && !stored.cookiesFile, '不保留旧版明文镜像')
    ok(!after.includes('SESSDATA') && after.includes('foo\tbar'), '只剥掉 B 站域 cookie')
    await acquire.prepare(stored)
    eq(bili.hasCookie(), false, 'logout 后 prepare 不再恢复登录')
    // 文件缺失 → 旧 STATE 镜像不能复活
    await writeFile(join(root, 'other-cookies.txt'), '# Netscape HTTP Cookie File\n.bilibili.com\tTRUE\t/\tFALSE\t0\tSESSDATA\tcafe\n', 'utf8')
    const r2 = await settings({ cookiesFile: join(root, 'other-cookies.txt') })
    eq(r2.status, 200, '切换到另一 cookie 文件')
    await acquire.prepare({ ...r2.data.settings, biliCookie: '' })
    eq(bili.hasCookie(), true, '新 cookie 文件生效')
    ok(!existsSync(cookiesFile), '不再完整复制外部文件')
    await rm(join(root, 'other-cookies.txt'), { force: true })
    await acquire.prepare({ ...r2.data.settings, biliCookie: '' })
    eq(bili.hasCookie(), false, 'cookiesFile 缺失时删除旧镜像，不复活')
  })

  await test('TTL 清理：仅清理过期记录和本实例可确认归属的孤儿目录', async () => {
    const ttl = await settings({ workTtlHours: 1 })
    eq(ttl.status, 200, 'TTL 设为 1 小时')
    const { evidenceStore } = await import('../lib/storage.mjs')
    await mkdir(oldWorkDir, { recursive: true })
    await writeFile(join(oldWorkDir, 'f.jpg'), 'x')
    const old = '2000-01-01T00:00:00.000Z'
    await utimes(oldWorkDir, new Date(old), new Date(old))
    await writeFile(join(stateDir, 'state-sess-old.json'), JSON.stringify({
      videos: { [`vlens-regression-old-${process.pid}`]: { id: `vlens-regression-old-${process.pid}`, title: '过期', workDir: oldWorkDir, createdAt: old, lastAccess: old } },
    }), 'utf8')
    await mkdir(orphanDir, { recursive: true })
    await writeFile(join(orphanDir, 'x.txt'), 'x')
    await utimes(orphanDir, new Date(old), new Date(old))
    const { dir: interrupted } = await evidenceStore(stateDir, workRoot).begin()
    await utimes(interrupted, new Date(old), new Date(old))
    const res = await tool('cleanup', {}, 'sess-prune')
    ok(res.ok, 'cleanup ok')
    eq(existsSync(join(stateDir, 'state-sess-old.json')), false, '过期 state 文件被删')
    eq(existsSync(oldWorkDir), false, '过期工作目录被删')
    eq(existsSync(orphanDir), true, '无标记的孤儿工作目录保留')
    eq(existsSync(interrupted), false, '本实例上次中断的孤儿工作目录被删')
    ok(existsSync(join(stateDir, 'state-sess-A.json')), true, '未过期记录保留')

    // workTtlHours=0 表示关闭自动清理：过期记录也不应被删
    const off = await settings({ workTtlHours: 0 })
    eq(off.status, 200, 'TTL 设为 0（关闭）')
    await mkdir(oldWorkDir, { recursive: true })
    await writeFile(join(oldWorkDir, 'f.jpg'), 'x')
    await utimes(oldWorkDir, new Date(old), new Date(old))
    await writeFile(join(stateDir, 'state-sess-old2.json'), JSON.stringify({
      videos: { [`vlens-regression-old-${process.pid}`]: { id: `vlens-regression-old-${process.pid}`, title: '过期2', workDir: oldWorkDir, createdAt: old, lastAccess: old } },
    }), 'utf8')
    await tool('cleanup', {}, 'sess-prune2')
    ok(existsSync(join(stateDir, 'state-sess-old2.json')), 'TTL=0 时 cleanup 不删过期 state')
    ok(existsSync(oldWorkDir), 'TTL=0 时不删工作目录')
    await settings({ workTtlHours: 24 })
    await tool('cleanup', {}, 'sess-prune3')
    ok(!existsSync(join(stateDir, 'state-sess-old2.json')), '恢复 TTL 后过期 state 被清')
    ok(!existsSync(oldWorkDir), '恢复 TTL 后过期工作目录被清')
  })

  await test('/history 递归扫描、相对路径、limit；非法 URL 400', async () => {
    await mkdir(join(downloads, 'sub'), { recursive: true })
    await writeFile(join(downloads, 'sub', 'clip.mp4'), Buffer.alloc(10))
    await writeFile(join(downloads, 'note.txt'), 'ignored')
    const h = await route('GET', '/history?limit=5')
    eq(h.data.ok, true, 'history ok')
    ok(h.data.items.some((i) => i.rel === join('sub', 'clip.mp4') || i.rel === 'sub/clip.mp4'), '返回相对路径')
    ok(!h.data.items.some((i) => i.name === 'note.txt'), '非媒体扩展名忽略')
    const p = await route('POST', '/probe', { url: 'ftp://x' })
    eq(p.status, 400, '/probe 非法 URL 400')
    const d = await route('POST', '/download', { url: 'not-a-url' })
    eq(d.status, 400, '/download 非法 URL 400')
  })
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {})
  for (const d of [workDir, oldWorkDir, orphanDir]) await rm(d, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n通过 ${passed} 项，失败 ${failed} 项`)
process.exit(failed ? 1 : 0)

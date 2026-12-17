/**
 * 离线集成测试：用本机 HTTP server 模拟远端流，验证原生下载引擎的真实选流、
 * videoId-only 选择、失败关闭与多画质文件名不覆盖。
 */
import http from 'node:http'
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let passed = 0
function ok(cond, msg) { if (!cond) throw new Error(msg); passed += 1; console.log('  ✓ ' + msg) }

const root = await mkdtemp(join(tmpdir(), 'vlens-engine-sel-'))
process.env.DSH_HOME = join(root, 'home')

const { startDouyinDownload } = await import('../lib/engines/douyin.mjs')
const { startXhsDownload } = await import('../lib/engines/xhs.mjs')
const { listEngineJobs } = await import('../lib/engines/acquire.mjs')

const routes = {
  '/dy-1080': Buffer.from('dy-1080-content'),
  '/dy-720': Buffer.from('dy-720-content'),
  '/xhs-origin': Buffer.from('xhs-origin-content'),
  '/xhs-h265': Buffer.from('xhs-h265-content'),
}
const server = http.createServer((req, res) => {
  const b = routes[req.url]
  if (!b) { res.statusCode = 404; res.end(); return }
  res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': b.length })
  res.end(b)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

async function runJob(start, args, info) {
  const job = await start(args, { info })
  let st = null
  for (let i = 0; i < 120; i++) {
    await sleep(50)
    st = listEngineJobs().find((j) => j.id === job.id)
    if (st && st.status !== 'running') break
  }
  return st
}

try {
  const dyInfo = {
    title: '测试视频', awemeId: '123456789',
    videos: [
      { id: 'dy:high:1080', qn: 1080, group: 'dy:high:1080', groupLabel: '1080P 高清', label: '1080P 高清', fps: 30, codec: 'H.264', width: 1920, height: 1080, size: 0, bandwidth: 0, url: `${base}/dy-1080`, backups: [] },
      { id: 'dy:share:720', qn: 720, group: 'dy:share:720', groupLabel: '720P 无水印', label: '720P 无水印', fps: 30, codec: 'H.264', width: 1280, height: 720, size: 0, bandwidth: 0, url: `${base}/dy-720`, backups: [] },
    ],
    images: [], covers: [], up: { name: '', face: '' },
  }
  const dyOut = join(root, 'douyin')
  let st = await runJob(startDouyinDownload, { url: 'http://x.test/a', outDir: dyOut, pick: { videoId: 'dy:high:1080' } }, dyInfo)
  ok(st?.status === 'done', '抖音 videoId-only 选中 1080P 下载完成')
  let files = (await readdir(dyOut)).sort()
  ok(files.length === 1 && files[0].includes('[1080P 高清 30fps H.264]'), '抖音 1080P 文件名带质量后缀')
  ok((await readFile(join(dyOut, files[0]))).toString() === 'dy-1080-content', '抖音下载内容与所选变体一致')

  st = await runJob(startDouyinDownload, { url: 'http://x.test/a', outDir: dyOut, pick: { videoId: 'dy:share:720' } }, dyInfo)
  files = (await readdir(dyOut)).sort()
  const file720 = files.find((f) => f.includes('[720P 无水印 30fps H.264]'))
  ok(st?.status === 'done' && files.length === 2 && Boolean(file720), '抖音第二个变体写不同文件名，不覆盖 1080P')
  ok((await readFile(join(dyOut, file720))).toString() === 'dy-720-content', '抖音 720P 下载内容正确')

  st = await runJob(startDouyinDownload, { url: 'http://x.test/a', outDir: dyOut, pick: { videoId: 'dy:not-found' } }, dyInfo)
  ok(st?.status === 'error' && /所选画质不存在/.test(st?.error || ''), '抖音无效 videoId 失败关闭，不静默换成别的流')
  ok((await readdir(dyOut)).length === 2, '抖音失败请求不产生额外文件')

  const xhsInfo = {
    title: '测试笔记', noteId: 'note123',
    videos: [
      { id: 'xhs:origin', qn: 9999, group: 'xhs:origin', groupLabel: '原画', label: '原画', fps: 60, codec: '原码', width: 1080, height: 1920, bandwidth: 0, url: `${base}/xhs-origin`, backups: [] },
      { id: 'xhs:1080:h265:1200000', qn: 1080, group: 'xhs:1080', groupLabel: '1080P', label: '1080P', fps: 60, codec: 'H.265', width: 1080, height: 1920, bandwidth: 1200000, url: `${base}/xhs-h265`, backups: [] },
    ],
    images: [], covers: [], up: { name: '', face: '' },
  }
  const xhsOut = join(root, 'xhs')
  st = await runJob(startXhsDownload, { url: 'http://x.test/x', outDir: xhsOut, pick: { videoId: 'xhs:origin' } }, xhsInfo)
  files = (await readdir(xhsOut)).sort()
  ok(st?.status === 'done' && files.length === 1 && files[0].includes('[原画 60fps 原码]'), '小红书 videoId-only 下载原画并带质量后缀')
  ok((await readFile(join(xhsOut, files[0]))).toString() === 'xhs-origin-content', '小红书原画下载内容正确')

  st = await runJob(startXhsDownload, { url: 'http://x.test/x', outDir: xhsOut, pick: { videoId: 'xhs:1080:h265:1200000' } }, xhsInfo)
  files = (await readdir(xhsOut)).sort()
  const xhsH265 = files.find((f) => f.includes('[1080P 60fps H.265 1200kbps]'))
  ok(st?.status === 'done' && files.length === 2 && Boolean(xhsH265), '小红书 H.265 变体写不同文件名，不覆盖原画')
  ok((await readFile(join(xhsOut, xhsH265))).toString() === 'xhs-h265-content', '小红书 H.265 下载内容正确')

  st = await runJob(startXhsDownload, { url: 'http://x.test/x', outDir: xhsOut, pick: { videoId: 'xhs:missing' } }, xhsInfo)
  ok(st?.status === 'error' && /所选画质不存在/.test(st?.error || ''), '小红书无效 videoId 失败关闭')
  ok((await readdir(xhsOut)).length === 2, '小红书失败请求不产生额外文件')
} catch (e) {
  console.error(e)
  process.exitCode = 1
} finally {
  await new Promise((r) => server.close(r))
  await rm(root, { recursive: true, force: true })
}
console.log(`\n=== 通过 ${passed} 项 ===`)

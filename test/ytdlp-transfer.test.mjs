import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transferYtdlp } from '../lib/engines/ytdlp-transfer.mjs'

// 真子进程，假 yt-dlp；本测试不依赖网络或 Python。
const name = '汉字与空格 [123] [137+140].mp4'
async function fixture(mode, args) {
  const stage = args[args.indexOf('-P') + 1]
  const old = join(dirname(stage), name)
  const path = join(stage, mode === 'mp3' ? '音频.mp3' : name)
  await writeFile(path + '.part', 'partial')
  console.log('[download] Destination: ' + old)
  console.error(`Merging formats into "${old}"`)
  if (mode === 'cancel') {
    setTimeout(() => { process.exitCode = 2 }, 5000)
    console.log('VLENS_BYTES ["137",8,10]')
    return
  }
  if (mode === 'error') {
    console.error('ERROR: HTTP Error 403 https://invalid.test/secret-data')
    process.exitCode = 1
    return
  }
  if (mode === 'unreported') return
  await writeFile(path, mode === 'empty' ? '' : 'ready')
  console.log('VLENS_BYTES ["137",8,0]\r\nVLENS_BYTES not-json')
  console.log('VLENS_BYTES ["137",10,10]\r\nVLENS_BYTES ["140",7,7]')
  console.log('VLENS_POST Merger')
  const result = Buffer.from('VLENS_FILE ' + JSON.stringify(mode === 'outside' ? old : path))
  const cut = result.indexOf(Buffer.from('汉')) + 1
  process.stdout.write(result.subarray(0, cut))
  process.stdout.write(result.subarray(cut)) // 刻意无最后换行
}

async function verify() {
  const dir = await mkdtemp(join(tmpdir(), 'vlens-transfer-'))
  const old = join(dir, name)
  let item, args, controller
  const run = (mode, extra = {}) => {
    controller = new AbortController()
    const part = { name: 'download', received: 0, total: 0 }
    if (mode === 'cancel') Object.defineProperty(part, 'received', { set() { controller.abort() } })
    item = { status: 'working', file: null, parts: [part] }
    return transferYtdlp({
      dir, item, signal: controller.signal, base: ['--newline'], kill: child => child.kill('SIGKILL'),
      video: { id: '137', merge: true, ext: 'mp4' }, multiple: true, url: 'https://invalid.test/video',
      invoke(_, values) {
        args = values
        return { cmd: process.execPath, args: [fileURLToPath(import.meta.url), 'fixture', mode, ...args] }
      },
      ...extra,
    })
  }
  try {
    await writeFile(old, 'original')
    for (const [mode, expected] of [['error', /HTTP Error 403/], ['cancel', /已取消/], ['unreported', /成品路径/], ['outside', /成品路径/], ['empty', /为空/]]) {
      await assert.rejects(run(mode), err => expected.test(err.message) && !err.message.includes('secret-data'))
      assert.equal(item.file, null)
      assert.deepEqual(await readdir(dir), [name])
      assert.equal(await readFile(old, 'utf8'), 'original')
    }
    await assert.rejects(run('no-spawn', { invoke: () => ({ cmd: join(dir, 'missing'), args: [] }) }), /无法启动/)
    await assert.rejects(run('invalid', { video: { id: '137/best' } }), /画质 ID/)
    await assert.rejects(run('wrong-audio', { audioOnly: true }), /未生成 MP3/)
    await run('video', { ffmpeg: 'local-ffmpeg' })
    const value = opt => args[args.indexOf(opt) + 1]
    assert.match(value('-o'), /\[%\(format_id\)s\]/)
    assert.ok(value('-f').split('/').every(format => format.startsWith('137+bestaudio')), '分轨不能降级成无声视频')
    assert.match(value('--print'), /^after_move:VLENS_FILE %\(filepath\)j$/)
    assert.match(value('--progress-template'), /progress\.downloaded_bytes/)
    assert.equal(value('--ffmpeg-location'), 'local-ffmpeg')
    assert.equal(item.status, 'done')
    assert.deepEqual(item.parts.map(p => [p.received, p.total]), [[10, 10], [7, 7]])
    assert.equal(item.file, join(dir, '汉字与空格 [123] [137+140] (1).mp4'))
    assert.equal(await readFile(old, 'utf8'), 'original')
    assert.equal(await readFile(item.file, 'utf8'), 'ready')
    await run('mp3', { audioOnly: true, video: null })
    assert.equal(value('--audio-format'), 'mp3')
    assert.doesNotMatch(value('-o'), /format_id/)
    assert.equal(item.file, join(dir, '音频.mp3'))
    assert.equal((await readdir(dir)).length, 3)
    console.log('✓ yt-dlp 结构化进度、成品、音频、取消和异常隔离')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

if (process.argv[2] === 'fixture') await fixture(process.argv[3], process.argv.slice(4))
else await verify()

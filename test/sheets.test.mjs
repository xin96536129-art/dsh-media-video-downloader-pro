import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { buildSheets } from '../lib/sheets.mjs'

const exec = promisify(execFile)
const cfg = { sheetCells: 9, sheetCanvas: 512, jpegQuality: 3 }
const fmtTime = t => `00:${t.toFixed(3).padStart(6, '0')}`
const dir = await mkdtemp(join(tmpdir(), 'vlens-sheets-'))
const paths = [join(dir, '1 竖图.ppm'), join(dir, '2.ppm'), join(dir, '3.ppm')]
const frames = [{ t: 2, path: paths[1], label: '#2' }, { t: .125, path: paths[0] }, { t: 3, path: paths[2] }]
const controller = new AbortController()
const calls = []
const tools = {
  ff: 'ffmpeg', ffprobe: 'ffprobe', fmtTime, signal: controller.signal,
  async run(command, args, timeout, _env, signal) {
    assert.equal(signal, controller.signal)
    calls.push(command)
    if (command === 'ffprobe') return { code: 0, stdout: '90,160' }
    await writeFile(args.at(-1), 'new')
    return { code: 0 }
  },
}

try {
  assert.deepEqual(await buildSheets([], dir, cfg, tools), [])
  await assert.rejects(buildSheets(frames, dir, { ...cfg, sheetCells: 0 }, tools), /格数/)
  assert.equal(calls.length, 0)
  const ten = Array.from({ length: 10 }, (_, i) => ({ t: 10 - i, path: paths[0] }))
  const sheets = await buildSheets(ten, dir, cfg, tools)
  assert.deepEqual(calls, ['ffprobe', 'ffmpeg', 'ffmpeg'])
  assert.deepEqual(sheets.map(s => s.times), [[1, 2, 3, 4, 5, 6, 7, 8, 9], [10]])
  assert.equal(ten[0].t, 10)
  assert.equal(sheets[0].cellH % 2, 0)
  assert.ok(sheets[0].cellW < sheets[0].cellH && sheets[0].cellH * 3 <= cfg.sheetCanvas)
  const one = { ...cfg, sheetCells: 1 }
  const fallback = []
  const withoutText = await buildSheets(frames.slice(0, 2), dir, one, {
    ...tools, ffprobe: '', run: async (cmd, args, ...rest) => {
      const hasStamp = args[args.indexOf('-filter_complex') + 1].includes('drawtext=')
      fallback.push(hasStamp)
      if (hasStamp) return { code: 1, stderr: 'No such filter: drawtext' }
      return tools.run(cmd, args, ...rest)
    },
  })
  assert.deepEqual(withoutText.map(s => s.times), [[.125], [2]])
  assert.deepEqual(fallback, fallback[0] ? [true, false, false] : [false, false])
  const previous = sheets[0].path
  await writeFile(previous, 'old')
  let n = 0
  await assert.rejects(buildSheets(frames, dir, one, {
    ...tools, ffprobe: '', run: async (...args) => ++n === 2 ? { code: 1, stderr: 'bad frame' } : tools.run(...args),
  }), /第 2 张/)
  assert.equal(n, 2)
  await assert.rejects(buildSheets(frames, dir, cfg, {
    ...tools, ffprobe: '', run: async () => ({ code: 0 }),
  }), /合成失败/)
  await assert.rejects(buildSheets(frames, dir, cfg, {
    ...tools, ffprobe: '', run: async (...args) => { controller.abort(); return tools.run(...args) },
  }), { name: 'AbortError' })
  await assert.rejects(buildSheets(frames, dir, cfg, tools), { name: 'AbortError' })
  assert.equal(await readFile(previous, 'utf8'), 'old')
  assert.deepEqual((await readdir(dir)).sort(), ['sheet01.jpg', 'sheet02.jpg'])
  console.log('✓ 宫格：按页调用、时序、缺页、旧成品、取消和临时清理')

  const opts = { windowsHide: true, timeout: 15000 }
  const present = async name => exec(name, ['-version'], opts).then(() => true, err => {
    if (err.code === 'ENOENT') return false
    throw err
  })
  if (await present('ffmpeg') && await present('ffprobe')) {
    const renders = []
    const real = { ...tools, signal: null, async run(command, args) {
      if (command === 'ffmpeg') renders.push(args[args.indexOf('-filter_complex') + 1])
      try { return { code: 0, ...await exec(command, args, opts) } }
      catch (err) { return { code: err.code, stderr: err.stderr } }
    } }
    // 合成 RGB 输入；FFmpeg 解码输出后检查每格真正的颜色和未填区域。
    for (let i = 0; i < paths.length; i++) {
      const [w, h] = i === 1 ? [127, 77] : [81, 143]
      const rgb = Buffer.alloc(w * h * 3)
      for (let p = i; p < rgb.length; p += 3) rgb[p] = 255
      await writeFile(paths[i], Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`), rgb]))
    }
    const [page] = await buildSheets(frames, dir, cfg, real)
    assert.deepEqual(page.times, [.125, 2, 3])
    const { cellW: w, cellH: h } = page
    const pixels = async path => (await exec('ffmpeg', ['-v', 'error', '-i', path, '-frames:v', '1',
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { ...opts, encoding: 'buffer' })).stdout
    const img = await pixels(page.path)
    assert.equal(img.length, 4 * w * h * 3)
    for (let i = 0; i < 4; i++) {
      const k = ((Math.floor(i / 2) * h + h / 2) * w * 2 + i % 2 * w + w / 2) * 3
      assert.deepEqual([...img.subarray(k, k + 3)].map(v => v > 128), [i === 0, i === 1, i === 2])
    }
    if (renders.at(-1).includes('drawtext=')) {
      assert.ok(renders.at(-1).includes('00\\:00.125') && renders.at(-1).includes('#2'))
      assert.ok(img.some((red, i) => i % 3 === 0 && red > 160 && img[i + 1] > 160 && img[i + 2] < 120), '时码黄字实际可见')
    }
    const [single] = await buildSheets([frames[0]], dir, one, real)
    assert.equal((await pixels(single.path)).length, single.cellW * single.cellH * 3)
    assert.ok(single.cellW > single.cellH)
    console.log(`✓ 真实 FFmpeg：非整页、横竖混排、奇数边长、单格、${renders.at(-1).includes('drawtext=') ? '烧录时间戳' : '无字体回落'}`)
  } else {
    console.log('跳过真实宫格：系统未同时提供 ffmpeg 与 ffprobe')
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}

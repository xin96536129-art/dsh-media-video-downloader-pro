import { existsSync } from 'node:fs'
import { mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'

const defaultFont = [
  'C:/Windows/Fonts/arial.ttf', 'C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/segoeui.ttf',
  '/System/Library/Fonts/Helvetica.ttc', '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf',
].find(file => existsSync(file))

async function aspectRatio(path, { ffprobe, run, signal }) {
  if (!ffprobe) return 1
  const r = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=width,height', '-of', 'csv=p=0', path], 20000, null, signal)
  const [w, h] = String(r.stdout).trim().split(',').map(Number)
  return r.code === 0 && w > 0 && h > 0 ? w / h : 1
}

// 宫格两边均受 canvas 限制；竖图优先多列，横图优先多行。末页按实际数量排版。
function layout(count, ratio, canvas) {
  const cols = (ratio < 1 ? Math.ceil : Math.round)(Math.sqrt(count))
  const rows = Math.ceil(count / cols)
  const w = canvas / cols
  const h = canvas / rows
  const even = n => Math.max(48, Math.floor(n / 2) * 2)
  return { cols, cellW: even(Math.min(w, h * ratio)), cellH: even(Math.min(h, w / ratio)) }
}

function stamp(frame, font, fmtTime, w, h) {
  if (!font) return ''
  // 只允许本地生成的图号、时码进入滤镜，不插入站点元数据。
  const label = /^#\d+$/.test(frame.label) ? frame.label : fmtTime(frame.t)
  if (!/^[\d:.]+$|^#\d+$/.test(label)) throw new Error('宫格时码格式不正确')
  const escape = value => value.replace(/:/g, '\\:')
  const size = Math.max(8, Math.min(56, Math.round(h / 10), Math.floor((w - 8) / (.62 * label.length))))
  const margin = Math.max(3, Math.round(size / 3))
  return `,drawtext=fontfile='${escape(font)}':text='${escape(label)}':expansion=none:x=${margin}:y=${margin}:fontsize=${size}:fontcolor=yellow:box=1:boxcolor=black@0.65:boxborderw=${margin - 1}`
}

function graph(chunk, { cols, cellW: w, cellH: h }, font, fmtTime) {
  const filters = chunk.map((frame, i) =>
    `[${i}:v:0]scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=yuv420p${stamp(frame, font, fmtTime, w, h)}[v${i}]`)
  // xstack 至少需要两个输入；不满行的空白直接交给 fill，无需生成占位图。
  if (chunk.length === 1) return filters[0].replace(/\[v0\]$/, '[sheet]')
  const inputs = chunk.map((_, i) => `[v${i}]`).join('')
  const cells = chunk.map((_, i) => `${(i % cols) * w}_${Math.floor(i / cols) * h}`).join('|')
  return [...filters, `${inputs}xstack=inputs=${chunk.length}:layout=${cells}:fill=black[sheet]`].join(';')
}

/** 一页只启动一次 FFmpeg，缩放、标注和拼接在同一滤镜图完成，不落中间帧。 */
export async function buildSheets(frameItems, outDir, cfg, tools) {
  const { ff, run, signal, fmtTime } = tools
  const { sheetCells: per, sheetCanvas: canvas, jpegQuality } = cfg
  signal?.throwIfAborted()
  if (!frameItems.length) return []
  if (!ff) throw new Error('找不到 ffmpeg，无法合成宫格')
  if (!Number.isInteger(per) || per < 1 || per > 16 || !Number.isInteger(canvas) || canvas < 256 || canvas > 4096) {
    throw new Error('宫格格数或画布尺寸超出范围')
  }
  const list = frameItems.slice().sort((a, b) => a.t - b.t)
  const ratio = await aspectRatio(list[0].path, tools)
  signal?.throwIfAborted()
  const temp = await mkdtemp(join(outDir, '.sheets-'))
  const sheets = []
  let font = defaultFont
  try {
    for (let start = 0; start < list.length; start += per) {
      signal?.throwIfAborted()
      const chunk = list.slice(start, start + per)
      const index = sheets.length + 1
      const name = `sheet${String(index).padStart(2, '0')}.jpg`
      const file = join(temp, name)
      const grid = layout(chunk.length, ratio, canvas)
      const render = () => run(ff, [
        '-y', '-nostdin', '-hide_banner', '-loglevel', 'error', '-filter_complex_threads', '1',
        ...chunk.flatMap(f => ['-threads', '1', '-max_pixels', '67108864', '-i', f.path]),
        '-filter_complex', graph(chunk, grid, font, fmtTime), '-map', '[sheet]',
        '-threads', '1', '-frames:v', '1', '-q:v', String(jpegQuality), '-update', '1', file,
      ], 120000, null, signal)
      let result = await render()
      signal?.throwIfAborted()
      if (result.code !== 0 && font && /drawtext|fontconfig|freetype|load font/i.test(result.stderr)) {
        font = null // 精简版 FFmpeg 可能未编译文字滤镜；保留图像和独立时间轴。
        await rm(file, { force: true })
        signal?.throwIfAborted()
        result = await render()
        signal?.throwIfAborted()
      }
      if (result.code !== 0 || !(await stat(file).catch(() => null))?.size) {
        throw new Error(`第 ${index} 张宫格合成失败，请检查素材和 ffmpeg 滤镜支持`)
      }
      sheets.push({ index, path: join(outDir, name), times: chunk.map(f => f.t), cellW: grid.cellW, cellH: grid.cellH })
    }
    signal?.throwIfAborted()
    for (const sheet of sheets) await rename(join(temp, basename(sheet.path)), sheet.path)
    return sheets
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

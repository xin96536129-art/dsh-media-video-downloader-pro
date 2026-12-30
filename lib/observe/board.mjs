import { fail, runMedia } from './clock.mjs'
import { labelStrip } from './visual.mjs'

const MIN_SLOT = (9 * 6 + 3) * 2 // nine glyphs at 2x, matching labelStrip

// The page (including duplicate positions) has already been selected, approved
// and read. Never seek, fetch, reorder or infer new observations here.
function distinct(frames) {
  const tiles = [], ids = new Map()
  const positions = frames.map(f => {
    const { item, pts, start, crop, sourceBox, width, height, data, label } = f
    const prefix = /^([A-Z0-9._-]{1,14})-[1-6](?:\.1)?$/.exec(label)?.[1]
    if (!prefix || (tiles.length && tiles[0].prefix !== prefix) || !Number.isInteger(item) ||
        ![width, height].every(n => Number.isInteger(n) && n >= 1 && n <= 640) || f.labelHeight !== 0 ||
        f.mediaType !== 'raw/rgba' || !Buffer.isBuffer(data) || data.length !== 4 * width * height) fail()
    // Equal pixels do not establish identity. An explicit full-size crop is
    // distinct from the whole frame even if both round to the same sourceBox.
    const key = JSON.stringify([item, pts, start, crop, sourceBox])
    if (!ids.has(key)) {
      ids.set(key, tiles.length)
      tiles.push({ prefix, label: `${tiles.length + 1}-${prefix}`, width, height, data })
    }
    const index = ids.get(key), first = tiles[index]
    if (first.width !== width || first.height !== height || !first.data.equals(data)) fail()
    return index
  })
  return { tiles, positions }
}

// Try every line break (at most 32) in first-occurrence order. A requested
// detail may also sit to the right of the sequence, e.g. 2x2 + a portrait.
function layout(tiles, focus, env) {
  const edge = Math.min(1280, env.maxDimension ?? 1280), area = Math.min(900000, env.maxPixels ?? 900000)
  const gap = 4
  for (const factor of [1, .95, .9, .8, .7, .6, .5]) {
    const sizes = tiles.map(({ width, height, label }, i) => {
      // Aim for ~390x219 per 16:9 tile on a full page; with emphasis,
      // ~320x180 plus the selected unshrunk preview. Never enlarge a crop.
      const target = focus === i || tiles.length === 1 ? width * height : focus == null ? 512000 / tiles.length : 57600
      const scale = factor * Math.min(1, Math.sqrt(target / (width * height)))
      const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale))
      const slot = Math.max(w, MIN_SLOT), labelHeight = 22 * Math.ceil(label.length / Math.floor((slot / 2 - 3) / 6))
      return { i, slot, w, h, labelHeight }
    })
    let best
    for (const side of focus != null && tiles.length > 1 ? [false, true] : [false]) {
      const run = side ? sizes.filter(t => t.i !== focus) : sizes
      // On ties, leave a partial row at the end rather than the start.
      for (let mask = (1 << (run.length - 1)) - 1; mask >= 0; mask--) {
        const cells = []
        let x = 0, y = 0, width = 0, height = 0
        const place = ({ i, slot, w, h, labelHeight }) => {
          const box = [x + Math.floor((slot - w) / 2), y + labelHeight, w, h]
          cells[i] = { image: 1, cell: i + 1, label: tiles[i].label, box, labelHeight, previewSize: [w, h] }
          width = Math.max(width, x + slot)
          height = Math.max(height, y + h + labelHeight)
          x += slot + gap
        }
        for (const [j, t] of run.entries()) {
          if (j && mask & (1 << (j - 1))) { x = 0; y = height + gap }
          place(t)
        }
        if (side) { x = width + gap; y = 0; place(sizes[focus]) }
        if (!(Math.max(width, height) <= edge && width * height <= area)) continue
        const cost = width * height + .1 * Math.max(width, height) ** 2
        if (!best || best.cost > cost) best = { cost, cells, size: [width, height] }
      }
    }
    if (best) return best
  }
  fail('READ_LIMIT') // Do not omit a slot or shrink an entire page to a few pixels.
}

// One bounded RGBA input strip, one scale/pack/encode pass. Labels are
// separate rectangles, never pixels burned into the source or its crop.
function compose(tiles, cells) {
  const stride = Math.max(MIN_SLOT, ...tiles.map(t => t.width))
  const rows = tiles.reduce((n, t, i) => n + t.height + cells[i].labelHeight, 0)
  const input = Buffer.alloc(stride * rows * 4), filters = [], offsets = []
  let top = 0
  function add(data, width, height, x, y, w, h) {
    const i = filters.length
    for (let r = 0; r < height; r++) data.copy(input, (top + r) * stride * 4, r * width * 4, (r + 1) * width * 4)
    const scale = w === width && h === height ? '' : `,scale=${w}:${h}:flags=lanczos`
    filters.push(`[s${i}]crop=${width}:${height}:0:${top}:exact=1${scale},format=rgba[p${i}]`)
    offsets.push(`${x}_${y}`)
    top += height
  }
  for (const [i, { width, height, data }] of tiles.entries()) {
    const cell = cells[i], [x, y, w, h] = cell.box, slot = Math.max(MIN_SLOT, w)
    add(labelStrip([cell], slot, 2), slot, cell.labelHeight, x - Math.floor((slot - w) / 2), y - cell.labelHeight, slot, cell.labelHeight)
    add(data, width, height, x, y, w, h)
  }
  const pads = key => filters.map((_, i) => `[${key}${i}]`).join('')
  const graph = `[0:v]split=${filters.length}${pads('s')};${filters.join(';')};${pads('p')}` +
    `xstack=inputs=${filters.length}:layout=${offsets.join('|')}:fill=0x394559,format=rgba[out]`
  return { input, graph, geometry: `${stride}x${rows}` }
}

function translucent({ data }) {
  for (let p = 3; p < data.length; p += 4) if (data[p] !== 255) return true
  return false
}

// Check our one encoder's output geometry before publishing pixel coordinates.
function checkSize(data, jpeg, [w, h]) {
  if (data.length < 32) fail()
  if (jpeg) {
    const i = data.indexOf(Buffer.from([0xff, 0xc0, 0, 17, 8])) // baseline 8-bit, three components
    if (i < 2 || i + 9 > data.length || data.readUInt16BE() !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9 ||
        data.readUInt16BE(i + 5) !== h || data.readUInt16BE(i + 7) !== w) fail()
  } else if (data.readUInt32BE() !== 0x89504e47 || data.readUInt32BE(16) !== w || data.readUInt32BE(20) !== h ||
    data.toString('latin1', data.length - 8, data.length - 4) !== 'IEND') fail()
}

export async function makeBoard(frames, env, emphasis) {
  if (env.signal?.aborted) fail('CANCELED')
  if (!env.canImage || !env.imageCount) fail('DELIVERY_UNSUPPORTED')
  if (!frames.length || frames.length > 6 || frames.length > env.imageCount) fail('READ_LIMIT')
  if (emphasis !== undefined && (!Number.isInteger(emphasis) || emphasis < 1 || emphasis > frames.length)) fail('INVALID_VIEW')
  const maxBytes = Math.min(env.perImage, env.perMessage, 8 << 20)
  if (!(maxBytes > 0)) fail('READ_LIMIT')
  const { tiles, positions } = distinct(frames), focus = emphasis ? positions[emphasis - 1] : undefined
  const { cells, size } = layout(tiles, focus, env)
  const jpeg = env.mediaTypes.includes('image/jpeg') && !tiles.some(translucent) &&
    (!env.mediaTypes.includes('image/png') || tiles.some(t => t.width * t.height > 65536))
  const mediaType = jpeg ? 'image/jpeg' : 'image/png'
  if (!env.mediaTypes.includes(mediaType)) fail('DELIVERY_UNSUPPORTED')
  const { input, graph, geometry } = compose(tiles, cells)
  const codec = jpeg ? ['-c:v', 'mjpeg', '-q:v', '4', '-pix_fmt', 'yuvj444p']
    : ['-c:v', 'png', '-compression_level', '4', '-pix_fmt', 'rgba']
  const data = await runMedia(env.decoders.ff, ['-nostdin', '-xerror', '-f', 'rawvideo', '-pixel_format', 'rgba',
    '-video_size', geometry, '-i', 'pipe:0', '-filter_complex_threads', '1', '-filter_complex', graph,
    '-map', '[out]', '-frames:v', '1', ...codec, '-threads', '1', '-f', 'image2pipe', 'pipe:1'],
    { input, maxBytes, signal: env.signal, stage: 'FRAME' })
  if (env.signal?.aborted) fail('CANCELED')
  checkSize(data, jpeg, size)
  const image = { data, mediaType, name: `${tiles[0].prefix}-board.${jpeg ? 'jpg' : 'png'}` }
  return { image, board: { size, ...(focus != null && { emphasis: focus + 1 }) }, cells: positions.map(i => cells[i]) }
}

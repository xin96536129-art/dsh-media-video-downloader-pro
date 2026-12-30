import { fail, MAX_PIXELS } from './clock.mjs'

export const TILE = 32
const W = 96, H = 54, pixels = W * H
const subsampling = { 420: [2, 2], 422: [2, 1], 444: [1, 1], 440: [1, 2], 411: [4, 1], 410: [4, 4] }

// The rawvideo encoder writes tightly packed rows, then planes in descriptor
// order. Never infer a pixel layout from file size or nominal bits per pixel.
export function rasterLayout({ sourceWidth: width, sourceHeight: height, pixelFormat: format }) {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) fail('UNSUPPORTED_MEDIA')
  if (width * height > MAX_PIXELS) fail('READ_LIMIT', { stage: 'LAYOUT', reason: 'PIXELS', actual: width * height, limit: MAX_PIXELS })
  if (Math.max(width, height) > 32768) fail('READ_LIMIT', { stage: 'LAYOUT', reason: 'DIMENSION', actual: Math.max(width, height), limit: 32768 })
  if (typeof format !== 'string') fail('UNSUPPORTED_MEDIA')
  const planar = /^(?:(yuv|yuva|yuvj)(420|422|444|440|411|410)p|gray|gbrp|gbrap)(?:(9|10|12|14|16)(?:le|be))?$/.exec(format)
  const packed = /^(?:(rgb|bgr)24|(rgba|bgra|argb|abgr|rgb0|bgr0|0rgb|0bgr)|(?:(rgb|bgr)48|(rgba|bgra)64)(le|be))$/.exec(format)
  const pair = /^(yuyv|uyvy|yvyu)422$/.exec(format), ya = /^ya(?:8|16(le|be))$/.exec(format)
  if (!planar && !packed && !pair && !ya) fail('UNSUPPORTED_MEDIA')
  const depth = planar ? Number(planar[3] || 8) : packed?.[5] || ya?.[1] ? 16 : 8
  const little = !format.endsWith('be')
  const unit = depth === 8 ? 1 : 2, max = (1 << depth) - 1
  const word = little ? max : ((max & 255) << 8) | (max >>> 8)
  const planes = []
  let bytes = 0, channels
  function plane(sx = 1, sy = 1, components = 1) {
    const pitch = components * unit, line = Math.ceil(width / sx) * pitch, rows = Math.ceil(height / sy)
    const p = { offset: bytes, line, rows, pitch, sx, sy, dx: TILE / sx * pitch, dy: TILE / sy,
      mask: unit === 1 ? -1 : (word << 16) | word }
    planes.push(p)
    bytes += line * rows
    return (x, y) => p.offset + Math.floor(y / sy) * line + Math.floor(x / sx) * pitch
  }
  const rgb = !!packed || format.startsWith('gbr')
  if (pair) {
    if (width % 2) fail('UNSUPPORTED_MEDIA') // no partial YUV macropixels
    const at = plane(1, 1, 2), order = pair[1]
    planes[0].shared = 1 - order.indexOf('y') // byte shared with the adjacent pixel
    channels = [...'yuv'].map(c => (x, y) => at(c === 'y' ? x : x & ~1, y) + order.indexOf(c))
  } else if (ya) {
    channels = [plane(1, 1, 2)]
  } else if (packed) {
    const order = packed[1] || packed[2] || packed[3] || packed[4]
    const at = plane(1, 1, order.length)
    // Padding in rgb0/bgr0 is unspecified, unlike a real alpha component.
    if (order.includes('0')) planes[0].mask = ~(255 << (order.indexOf('0') * 8))
    channels = [...'rgb'].map(c => (x, y) => at(x, y) + order.indexOf(c) * unit)
  } else if (rgb) {
    const g = plane(), b = plane(), r = plane()
    channels = [r, g, b]
    if (format.startsWith('gbra')) plane()
  } else if (planar[1]) {
    const [sx, sy] = subsampling[planar[2]]
    channels = [plane(), plane(sx, sy), plane(sx, sy)]
    if (planar[1] === 'yuva') plane()
  } else channels = [plane()]
  if (bytes > 192 * 1024 * 1024) fail('READ_LIMIT', { stage: 'LAYOUT', reason: 'FRAME_BYTES', actual: bytes, limit: 192 * 1024 * 1024 })
  return { width, height, planes, bytes, channels, rgb, unit, little, max, depth }
}

// DataView supports unaligned plane starts and odd row lengths. Short-circuit
// only once the *same* source tile is known to have changed. No hashes, lossy
// conversions, thresholds, or sampling in this path.
function different(a, b, p, left, top, width, rows) {
  let start = p.offset + top * p.line + left
  for (let row = 0; row < rows; ++row, start += p.line) {
    const end = start + width
    let i = start
    for (; i + 4 <= end; i += 4) {
      if ((a.getUint32(i, true) ^ b.getUint32(i, true)) & p.mask) return true
    }
    for (; i < end; ++i) {
      if ((a.getUint8(i) ^ b.getUint8(i)) & (p.mask >>> (8 * ((i - start) & 3)))) return true
    }
  }
  return false
}

export function markChanges(planes, previous, current, { bits, cols, rows, stride }, index) {
  const offset = (index - 1) * stride
  let changed = 0, block = 0
  for (let y = 0; y < rows; ++y) {
    for (let x = 0; x < cols; ++x, ++block) {
      for (const p of planes) {
        const left = x * p.dx, top = y * p.dy
        const width = Math.min(p.dx, p.line - left), height = Math.min(p.dy, p.rows - top)
        if (!different(previous, current, p, left, top, width, height)) continue
        bits[offset + (block >> 3)] |= 1 << (block & 7)
        ++changed
        break
      }
    }
  }
  return changed
}

// A planar sample is in the half-open rectangle if its coded support intersects
// it. For a packed 4:2:2 edge, include the other half-pair's chroma byte only,
// not its unrelated Y. All other packed components have one value per pixel.
export function regionComparator({ planes, width, height, little, unit, max }, box, rms = false) {
  if (!Array.isArray(box) || box.length !== 4) fail('INVALID_VIEW')
  const [x, y, w, h] = box
  if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 || w <= 0 || h <= 0 ||
      x + w > width || y + h > height) fail('INVALID_VIEW')
  const regions = []
  for (const p of planes) {
    const left = Math.floor(x / p.sx) * p.pitch, right = Math.ceil((x + w) / p.sx) * p.pitch
    const top = Math.floor(y / p.sy), bottom = Math.ceil((y + h) / p.sy)
    regions.push({ p, left, top, bytes: right - left, rows: bottom - top })
    if (p.shared === undefined) continue
    if (x % 2) regions.push({ p, left: left - 2 + p.shared, top, bytes: 1, rows: h })
    if ((x + w) % 2) regions.push({ p, left: right + p.shared, top, bytes: 1, rows: h })
  }
  if (!rms) return (a, b) => regions.some(r => different(a, b, r.p, r.left, r.top, r.bytes, r.rows))
  // Optional priority only, not a visibility or semantic threshold. Count each
  // native component once, including shared chroma and alpha, but never padding.
  const compare = (a, b) => {
    let sum = 0, n = 0
    for (const r of regions) {
      const { p, left, top, bytes, rows } = r
      let pos = p.offset + top * p.line + left
      for (let j = 0; j < rows; ++j, pos += p.line) {
        const end = pos + bytes
        if (unit === 2) {
          for (let i = pos; i < end; i += 2) {
            const d = (a.getUint16(i, little) & max) - (b.getUint16(i, little) & max)
            sum += d * d
          }
          n += bytes / 2
        } else {
          for (let i = pos; i < end; i++) {
            if (p.mask !== -1 && !(p.mask & (255 << (8 * ((i - pos) & 3))))) continue
            const d = a.getUint8(i) - b.getUint8(i)
            sum += d * d
            n++
          }
        }
      }
    }
    return Math.sqrt(sum / n) / max
  }
  // Charge loop visits, including skipped rgb0 padding, not four components
  // for every gray/YUV pixel. Count chroma at odd crop edges as actually read.
  compare.visits = regions.reduce((v, r) => v + r.rows * r.bytes / unit, 0)
  return compare
}

// Motion/transition hints only. Stratified samples in each cell damp aliasing;
// they never determine whether a full-resolution block is marked. Preserve the
// source Y range, use a 601 approximation for RGB, and do not composite alpha.
export function thumbnail({ width, height, unit, max, little, rgb, channels }, sums = false) {
  const nx = Math.min(4, Math.ceil(width / W)), ny = Math.min(4, Math.ceil(height / H))
  const samples = nx * ny, scale = 255 / (max * samples), mono = channels.length === 1
  // A native 4:2:0 worker may supply the three planar integer sums instead.
  // Quantization, floating-point order and both histories remain identical.
  const offsets = sums ? null : new Uint32Array(pixels * samples * channels.length)
  let k = 0
  for (let y = 0; !sums && y < H; ++y) {
    for (let x = 0; x < W; ++x) {
      for (let j = 0; j < ny; ++j) {
        const v = Math.floor((y * ny + j + 0.5) * height / (H * ny))
        for (let i = 0; i < nx; ++i) {
          const u = Math.floor((x * nx + i + 0.5) * width / (W * nx))
          for (const at of channels) offsets[k++] = at(u, v)
        }
      }
    }
  }
  const gray = new Uint8Array(pixels)
  const history = [new Float64Array(2 * pixels), new Float64Array(2 * pixels)]
  return (frame, index) => {
    const prev = history[(index + 1) & 1], back = history[index & 1]
    let delta = 0, color = 0, colorBack = 0, pos = 0
    for (let i = 0; i < pixels; ++i) {
      let a = 0, b = 0, c = 0
      if (sums) {
        a = frame.getUint16(i * 2, true)
        b = frame.getUint16((i + pixels) * 2, true)
        c = frame.getUint16((i + pixels * 2) * 2, true)
        if (Math.max(a, b, c) > samples * max) fail()
      } else for (let s = 0; s < samples; ++s) {
        if (unit === 1) {
          a += frame.getUint8(offsets[pos++])
          if (!mono) {
            b += frame.getUint8(offsets[pos++])
            c += frame.getUint8(offsets[pos++])
          }
        } else {
          a += frame.getUint16(offsets[pos++], little) & max
          if (!mono) {
            b += frame.getUint16(offsets[pos++], little) & max
            c += frame.getUint16(offsets[pos++], little) & max
          }
        }
      }
      const y = rgb ? (0.299 * a + 0.587 * b + 0.114 * c) : a
      const luma = Math.round(y * scale)
      if (index) delta += Math.abs(luma - gray[i])
      gray[i] = luma
      if (mono) continue
      const u = (rgb ? (c - y) / 1.772 : b) * scale, v = (rgb ? (a - y) / 1.402 : c) * scale
      const j = 2 * i
      if (index) color += Math.abs(u - prev[j]) + Math.abs(v - prev[j + 1])
      if (index >= 2) colorBack += Math.abs(u - back[j]) + Math.abs(v - back[j + 1])
      back[j] = u
      back[j + 1] = v
    }
    return { index, gray, uv: mono || rgb ? undefined : back, width: W, height: H, delta: delta / pixels,
      colorDelta: color / (2 * pixels), colorBackDelta: colorBack / (2 * pixels) }
  }
}

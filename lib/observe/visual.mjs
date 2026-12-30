import { availableParallelism } from 'node:os'
import { fail, floorIndex, frameAt, inspectClock, localObject, MAX_PIXELS, MediaError, page, runMedia, seconds, sourceArgs } from './clock.mjs'
import { memoryRoom, systemMemory } from './resources.mjs'
import { replayBatch } from './replay.mjs'

const PREVIEW_EDGE = 640
const FRAME_OUTPUT = 48 * 1024 * 1024
const opaqueVideoCodecs = new Set(['h264', 'hevc', 'av1', 'mpeg4', 'mpeg2video', 'mjpeg'])

export async function inspectMedia(file, options) {
  try {
    const { meta, visual, frame } = await inspectClock(file, options)
    if (!visual) return { ...meta, width: 0, height: 0 }
    const { width: sourceWidth, height: sourceHeight, sample_aspect_ratio: ratio } = visual
    const [num, den] = ratio && ratio !== 'N/A' && ratio !== '0:1' ? ratio.split(':').map(Number) : [1, 1]
    if (!(num > 0 && den > 0 && sourceWidth > 0 && sourceHeight > 0)) fail()
    const matrix = [...(frame?.side_data_list ?? []), ...(visual.side_data_list ?? [])].find(s => s.rotation !== undefined)
    const rotation = matrix?.rotation ?? ({ 1: 0, 3: 180, 6: -90, 8: 90 })[frame?.tags?.Orientation ?? 1]
    if (matrix?.displaymatrix) {
      const rows = matrix.displaymatrix.trim().split('\n').map(row => row.split(':')[1].trim().split(/\s+/).map(Number))
      const [[a, b, u], [c, d, v]] = rows
      // Don't silently turn a reflection or sheared display into a rotation.
      if (u || v || a * d - b * c !== 65536 ** 2 || (a && b) || (c && d)) fail('UNSUPPORTED_MEDIA')
    }
    if (![0, 90, -90, 180, -180].includes(rotation)) fail('UNSUPPORTED_MEDIA')
    const swap = Math.abs(rotation) === 90
    const w = Math.round(sourceWidth * Math.max(1, num / den)), h = Math.round(sourceHeight * Math.max(1, den / num))
    if (w * h > MAX_PIXELS) fail('READ_LIMIT', { stage: 'LAYOUT', reason: 'PIXELS', actual: w * h, limit: MAX_PIXELS })
    if (Math.max(w, h) > 32768) fail('READ_LIMIT', { stage: 'LAYOUT', reason: 'DIMENSION', actual: Math.max(w, h), limit: 32768 })
    const hdr = ['smpte2084', 'arib-std-b67'].includes(visual.color_transfer)
    return { ...meta, sourceWidth, sourceHeight, width: swap ? h : w, height: swap ? w : h,
      rotation, sar: [num, den], hdr, stream: visual.index }
  } catch (err) {
    if (err instanceof MediaError) throw err
    fail()
  }
}

// Invert the display transform, then round the *source* edges outwards. Crops
// never include the label, and never use a thumbnail or a previous result.
export function region(meta, crop = [0, 0, 1, 1], preview) {
  if (!Array.isArray(crop) || crop.length !== 4 || !crop.every(Number.isFinite)) fail('INVALID_VIEW')
  const { sourceWidth: w, sourceHeight: h, rotation, sar: [num, den] } = meta
  const [x, y, a, b] = crop, r = x + a, t = y + b
  if (!(x >= 0 && y >= 0 && a > 0 && b > 0 && r <= 1 && t <= 1)) fail('INVALID_VIEW')
  const [x0, y0, x1, y1] = rotation === 90 ? [1 - t, x, 1 - y, r]
    : rotation === -90 ? [y, 1 - r, t, 1 - x]
      : rotation ? [1 - r, 1 - t, 1 - x, 1 - y] : [x, y, r, t]
  const left = Math.floor(x0 * w + 1e-10), top = Math.floor(y0 * h + 1e-10)
  const cw = Math.ceil(x1 * w - 1e-10) - left, ch = Math.ceil(y1 * h - 1e-10) - top
  if (cw <= 0 || ch <= 0) fail('INVALID_VIEW')
  const sw = Math.round(cw * Math.max(1, num / den)), sh = Math.round(ch * Math.max(1, den / num))
  const rotate = rotation === 90 ? 'transpose=cclock' : rotation === -90 ? 'transpose=clock' : rotation ? 'hflip,vflip' : ''
  const swap = Math.abs(rotation) === 90
  const transform = ['format=rgba', `crop=${cw}:${ch}:${left}:${top}:exact=1`,
    sw !== cw || sh !== ch ? `scale=${sw}:${sh}:flags=lanczos` : '', rotate]
  let contentWidth = swap ? sh : sw, contentHeight = swap ? sw : sh
  // Scale only the displayed crop. Original coordinates and the label strip are independent.
  const edge = Math.max(sw, sh)
  if (preview && edge > PREVIEW_EDGE) {
    contentWidth = Math.max(1, Math.round(contentWidth * PREVIEW_EDGE / edge))
    contentHeight = Math.max(1, Math.round(contentHeight * PREVIEW_EDGE / edge))
    transform.push(`scale=${contentWidth}:${contentHeight}:flags=lanczos`)
  }
  return { sourceBox: [left, top, cw, ch], contentWidth, contentHeight, transform }
}

// A tiny fixed 5x7 alphabet (columns, LSB at top) permits an opaque, out-of-band
// label without a font lookup, a filter-language string, or a temporary file.
const glyphs = {
  0: '3e5149453e', 1: '00427f4000', 2: '4261514946', 3: '2141454b31', 4: '1814127f10',
  5: '2745454539', 6: '3c4a494930', 7: '0171090503', 8: '3649494936', 9: '064949291e',
  A: '7e1111117e', B: '7f49494936', C: '3e41414122', D: '7f4141221c', E: '7f49494941',
  F: '7f09090901', G: '3e4149497a', H: '7f0808087f', I: '00417f4100', J: '2040413f01',
  K: '7f08142241', L: '7f40404040', M: '7f020c027f', N: '7f0408107f', O: '3e4141413e',
  P: '7f09090906', Q: '3e4151215e', R: '7f09192946', S: '2649494932', T: '01017f0101',
  U: '3f4040403f', V: '1f2040201f', W: '7f2018207f', X: '6314081463', Y: '0304780403',
  Z: '6151494543', '-': '0808080808', '.': '0060600000', _: '4040404040',
}

export function labelStrip(frames, width, scale) {
  const height = frames[0].labelHeight, size = width * height * 4
  const columnsPerLine = Math.floor((width / scale - 3) / 6)
  const buffer = Buffer.alloc(size * frames.length, Buffer.from([11, 17, 27, 255]))
  for (const [i, { label }] of frames.entries()) {
    for (const [j, char] of [...label].entries()) {
      const columns = Buffer.from(glyphs[char], 'hex')
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 7; y++) {
          if (!(columns[x] & (1 << y))) continue
          for (let row = 0; row < scale; row++) {
            const top = 2 + y + Math.floor(j / columnsPerLine) * 11
            const pos = i * size + ((top * scale + row) * width + (2 + (j % columnsPerLine) * 6 + x) * scale) * 4
            buffer.fill(255, pos, pos + scale * 4)
          }
        }
      }
    }
  }
  return buffer
}

function splitImages(data, jpeg, frames, raw) {
  if (raw) {
    const size = frames[0].width * frames[0].height * 4
    if (data.length !== size * frames.length) fail('TIME_UNVERIFIED')
    for (const [i, frame] of frames.entries()) frame.data = data.subarray(i * size, (i + 1) * size)
    return
  }
  let i = 0
  for (const f of frames) {
    const start = i
    if (i >= data.length) fail('TIME_UNVERIFIED')
    if (jpeg) {
      if (data.readUInt16BE(i) !== 0xffd8) fail()
      i = data.indexOf(Buffer.from([0xff, 0xd9]), i + 2) + 2
      if (i < start + 4) fail()
    } else {
      if (data.readUInt32BE(i) !== 0x89504e47) fail()
      i += 8
      let type
      do {
        type = data.toString('latin1', i + 4, i + 8)
        i += data.readUInt32BE(i) + 12
        if (i > data.length) fail()
      } while (type !== 'IEND')
    }
    f.data = data.subarray(start, i)
  }
  if (i !== data.length) fail()
}

function groups(frames, clock) {
  if (!clock) return [frames]
  const result = []
  let last, key
  for (const f of frames.toSorted((a, b) => a.pts - b.pts)) {
    const k = floorIndex(clock.keys, pts => pts <= f.pts)
    if (!last || last.pts === f.pts || (key !== k && f.start - last.start > 2)) result.push([])
    result.at(-1).push(f)
    last = f
    key = k
  }
  return result
}

// Frame threading adds decoder contexts and delay. Only raise the input
// thread count for a substantial, bounded software preroll. Charge actual
// concurrent render reservations until close, not a permanent second copy
// of the largest possible page. Keep the RAM guard and half the free RAM out.
let renderingBytes = 0
function renderBytes(meta, outputPixels, threads) {
  // 16 reference pictures, private frame workers, RGBA stages and pipe copies.
  const pixels = meta.sourceWidth * meta.sourceHeight
  const native = pixels * (meta.pixelFormat === 'yuv420p' ? 1.5 : meta.pixelFormat === 'yuv420p10le' ? 3 : 8)
  return 4 * FRAME_OUTPUT + 8 * (pixels + outputPixels) + (16 + 2 * threads) * native
}
function inputThreads(meta, preroll, outputPixels) {
  const pixels = meta.sourceWidth * meta.sourceHeight
  if (preroll < 48 || preroll * pixels < 128_000_000 || Math.max(pixels, outputPixels) > 4096 * 2160 ||
    !['hevc', 'h264'].includes(meta.videoCodec) || !['yuv420p', 'yuv420p10le'].includes(meta.pixelFormat)) return 2
  try {
    const cores = availableParallelism(), { peak } = memoryRoom(systemMemory(), 0, renderingBytes)
    for (const n of [4, 3]) if (cores >= 2 * n && peak >= renderBytes(meta, outputPixels, n)) return n
  } catch { /* Keep the original decoder if the system cannot be measured. */ }
  return 2
}

async function render(file, meta, opts, frames, transform, scale, jpeg, maxBytes, linear = false) {
  const { width, labelHeight, contentWidth } = frames[0]
  const c = meta.videoClock, seek = [], select = []
  let timeout = 30000, threads = 2
  if (c) {
    const first = frames[0].pts, last = frames.at(-1).pts
    // -ss is just a demuxer hint. Retain absolute PTS and decoder preroll;
    // selection must match the measured ticks, not 'the next frame after -ss'.
    // Seeking directly to a trailing B frame can start at the *next* I frame
    // (its DTS precedes the requested PTS). Seek to the preceding access point.
    const key = c.keys[floorIndex(c.keys, pts => pts <= first)]
    if (!linear && key > c.first && key > 0) seek.push('-noaccurate_seek', '-seek_timestamp', '1', '-ss', (key * c.num / c.den).toFixed(6))
    // The number of returned frames is not the work needed for a long GOP.
    // Allow bounded preroll; the caller's whole-page deadline still wins.
    const preroll = frameAt(c, frames.at(-1).start) - (seek.length ? frameAt(c, seconds(c, key)) : 0)
    threads = inputThreads(meta, preroll, width * frames[0].height)
    timeout += Math.min(90000, Math.ceil(preroll * meta.sourceWidth * meta.sourceHeight / 250000))
    // Require each exact decoded PTS in order. In all-frame mode, also check
    // that the preceding decoded frame was the preceding requested frame.
    const test = frames.map((f, i) => `eq(selected_n,${i})*eq(pts,${f.pts})` +
      (opts.all && i ? `*eq(prev_pts,${frames[i - 1].pts})` : '')).join('+')
    select.push(`settb=${c.num}/${c.den}`, `trim=end_pts=${last + 1}`, `select='${test}'`)
  }
  // Retiming here is solely to pair each *already selected* image with its
  // own strip. No fps interpolation, rotation by the player, or audio output.
  const chain = [...select, 'sidedata=mode=delete', ...transform, 'setsar=1',
    contentWidth < width ? `pad=${width}:ih:0:0` : '', 'settb=1/1', 'setpts=N'].filter(Boolean).join(',')
  const raw = opts.board === true
  const codec = raw ? ['-c:v', 'rawvideo', '-pix_fmt', 'rgba']
    : jpeg ? ['-c:v', 'mjpeg', '-q:v', opts.preview === true ? '4' : '2', '-pix_fmt', 'yuvj444p']
    : ['-c:v', 'png', '-compression_level', '3', '-pix_fmt', 'rgba']
  const overlay = labelHeight ? ['-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', `${width}x${labelHeight}`,
    '-framerate', '1', '-i', 'pipe:0'] : []
  const stack = labelHeight ? '[body];[1:v][body]vstack=shortest=1' : ''
  const reservation = renderBytes(meta, width * frames[0].height, threads)
  const args = ['-nostdin', '-xerror', '-copyts', '-noautorotate', ...seek, ...sourceArgs(file, meta, threads),
    ...overlay, '-filter_complex_threads', '1', '-filter_complex', `[0:${meta.stream}]${chain}${stack}[out]`,
    '-map', '[out]', '-map_metadata', '-1', '-map_chapters', '-1', '-an', '-frames:v', String(frames.length),
    '-fps_mode', 'passthrough', ...codec, '-threads', raw ? '1' : '2', '-f', raw ? 'rawvideo' : 'image2pipe', 'pipe:1']
  let data
  renderingBytes += reservation
  try {
    data = await runMedia(opts.ff, args,
      { signal: opts.signal, input: labelHeight ? labelStrip(frames, width, scale) : undefined, maxBytes, stage: 'FRAME', timeout })
  } finally { renderingBytes -= reservation }
  try { splitImages(data, jpeg, frames, raw) } catch (error) {
    // Some demuxers seek past the preceding access point. Retry only an
    // incomplete exact selection, not corruption, budget or cancellation.
    if (seek.length && error.code === 'TIME_UNVERIFIED' && !opts.signal?.aborted) {
      return render(file, meta, opts, frames, transform, scale, jpeg, maxBytes, true)
    }
    throw error
  }
  return data.length
}

export async function readFrames(file, meta, opts) {
  try {
    if (opts.signal?.aborted) fail('CANCELED')
    // The board compositor consumes unlabelled preview pixels in memory, not
    // delivery images. It must never request a full-size raw page.
    if (opts.board === true && (opts.preview !== true || opts.clean !== true)) fail('INVALID_VIEW')
    if (meta.hdr) fail('DELIVERY_UNSUPPORTED') // no unlabelled HDR -> SDR conversion
    const { labelPrefix, slots } = opts
    if (typeof labelPrefix !== 'string' || !/^[A-Z0-9._-]{1,16}$/.test(labelPrefix)) fail('INVALID_VIEW')
    const result = page(meta, opts)
    // A refs run is a contiguous part of the approved page. Its labels must
    // stay identical to reading each slot separately with a "<slot>." suffix.
    if (slots !== undefined && (!Array.isArray(slots) || !opts.at || opts.offset || result.next != null ||
      slots.length !== result.frames.length || labelPrefix.length > 14 ||
      !result.frames.every((_, i) => Number.isInteger(slots[i]) && slots[i] >= 1 && slots[i] <= 6 &&
        (!i || slots[i] === slots[i - 1] + 1)))) fail('INVALID_VIEW')
    if (!result.frames.length) return result
    const preview = opts.preview === true
    const { contentWidth, contentHeight, sourceBox, transform } = region(meta, opts.crop, preview)
    // The longer edition prefix must not turn a narrow image into a wide
    // padded canvas. Wrap the label outside the pixels, never over the source.
    const chars = labelPrefix.length + (slots ? 3 : 1), row = Math.min(chars, 9)
    const preferred = Math.max(3, Math.min(10, Math.ceil(Math.max(contentWidth, contentHeight) / 480)))
    const scale = Math.max(2, Math.min(preferred, Math.floor(contentWidth / (row * 6 + 3))))
    const width = opts.clean ? contentWidth : Math.max(contentWidth, (row * 6 + 3) * scale)
    const lines = opts.clean ? 0 : Math.ceil(chars / Math.floor((width / scale - 3) / 6))
    const labelHeight = scale * 11 * lines, height = contentHeight + labelHeight
    if (width * height > MAX_PIXELS + 2_000_000) fail('READ_LIMIT')
    // Keep small details and potentially transparent formats (PNG, WebP, FFV1, etc.) in RGBA.
    const pixels = contentWidth * contentHeight
    // JPEG carries no alpha. A large full-frame view of a transparent video
    // must stay lossless PNG (as previews of non-opaque codecs already do)
    // instead of silently flattening its transparency.
    const alpha = /^(?:yuva|gbrap|ya|rgba|bgra|argb|abgr)|^pal8$/.test(meta.pixelFormat ?? '')
    const jpeg = preview
      ? pixels > 256 * 256 && !alpha && (meta.demuxer === 'jpeg_pipe' || opaqueVideoCodecs.has(meta.videoCodec))
      : !opts.clean && !opts.crop && pixels > 1_200_000 && !alpha && (meta.kind === 'video' || meta.demuxer === 'jpeg_pipe')
    // Delivery already uses the first image of each identity. Only share
    // within one verified object, one crop and one page. Keep every requested
    // position; direct readers still get an independently labelled image.
    const shared = opts.shareIdentity === true && meta.videoClock ? new Map() : null
    for (const [i, frame] of result.frames.entries()) {
      if (shared && !shared.has(frame.pts)) shared.set(frame.pts, frame)
      Object.assign(frame, { label: labelPrefix + (slots ? `${slots[i]}.1` : i + 1), width, height, labelHeight, sourceBox,
        contentWidth, contentHeight, mediaType: opts.board === true ? 'raw/rgba' : jpeg ? 'image/jpeg' : 'image/png' })
    }
    await localObject(file, meta.kind, meta)
    const targets = shared ? [...shared.values()] : result.frames
    const encode = (frames, bytes) => replayBatch(file, meta, opts, frames, bytes,
      frame => labelStrip([frame], width, scale), () => render(file, meta, opts, frames, transform, scale, jpeg, bytes))
    let remaining = FRAME_OUTPUT
    for (const batch of groups(targets, meta.videoClock)) {
      // Refs used to have one decoder budget per slot. Never turn a valid
      // page prefix into an error because grouping created a larger pipe.
      if (!slots || (remaining > 0 && width * height * batch.length <= MAX_PIXELS)) {
        try {
          remaining -= await encode(batch, remaining)
          continue
        } catch (e) {
          if (!slots || (batch.length === 1 && remaining === FRAME_OUTPUT) || opts.signal?.aborted ||
            !(e instanceof MediaError) || e.code !== 'READ_LIMIT' || e.diagnostic?.reason !== 'OUTPUT_BYTES') throw e
        }
      }
      for (const frame of batch) await encode([frame], FRAME_OUTPUT)
      remaining = 0
    }
    if (shared && shared.size !== result.frames.length) {
      for (const frame of result.frames) {
        const { data, label } = shared.get(frame.pts)
        Object.assign(frame, { data, label })
      }
    }
    if (opts.signal?.aborted) fail('CANCELED')
    return result
  } catch (err) {
    if (err instanceof MediaError) throw err
    fail()
  }
}

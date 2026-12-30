import { open } from 'node:fs/promises'

// A movie's elst.duration uses mvhd timescale, not the audio sample rate.
// Check the original integer fields instead of treating a near miss as a
// general tolerance. The demuxer has already enumerated every packet. Only
// investigate a single, rate-one edit of a non-fragmented primed AAC track.
function check(ok) { if (!ok) throw new Error('Unsupported edit') }

async function editInfo(file, object, signal, id) {
  const fd = await open(file, 'r')
  let budget = 512
  async function read(start, n, end) {
    signal?.throwIfAborted()
    check(--budget >= 0 && start + n <= end)
    const b = Buffer.alloc(n)
    check((await fd.read(b, 0, n, start)).bytesRead === n)
    return b
  }
  async function children({ start, end }) {
    const boxes = []
    while (start < end) {
      const b = await read(start, 8, end), n = b.readUInt32BE(0), type = b.toString('latin1', 4)
      // Deliberately do not interpret extended-size, implicit or fragmented
      // forms. A missing proof must never turn a failed scan into success.
      check(n >= 8 && n <= end - start && type !== 'moof' && type !== 'mvex')
      boxes.push({ type, start: start + 8, end: start + n })
      start += n
    }
    return boxes
  }
  function one(boxes, type) {
    const matches = boxes.filter(b => b.type === type)
    check(matches.length === 1)
    return matches[0]
  }
  async function header(boxes, type) {
    const { start, end } = one(boxes, type), b = await read(start, 20, end)
    check(b[0] === 0)
    return b
  }
  try {
    const st = await fd.stat()
    check(st.size === object.bytes && st.ino === object.ino && st.dev === object.dev && st.ctimeMs === object.changed)
    const movie = await children(one(await children({ start: 0, end: object.bytes }), 'moov'))
    const scale = (await header(movie, 'mvhd')).readUInt32BE(12)
    let track
    for (const box of movie.filter(b => b.type === 'trak')) {
      const boxes = await children(box)
      if ((await header(boxes, 'tkhd')).readUInt32BE(12) !== id) continue
      check(!track)
      track = boxes
    }
    check(track)
    const mdia = await children(one(track, 'mdia')), mdhd = await header(mdia, 'mdhd')
    const list = await children(one(track, 'edts')), elst = await header(list, 'elst')
    const box = one(list, 'elst')
    check(box.end - box.start === 20 && elst.readUInt32BE(4) === 1 && elst.readInt32BE(12) === 1024 &&
      elst.readUInt32BE(16) === 65536 && elst.readUInt32BE(0) === 0)
    return { scale, ticks: elst.readUInt32BE(8), rate: mdhd.readUInt32BE(12), duration: mdhd.readUInt32BE(16) }
  } finally { await fd.close() }
}

export async function aacEdit(ctx, t, first, end, last) {
  const { stream: s, count, num, den, maxPts } = t
  const samples = (count - 1) * 1024, packetEnd = maxPts + 1024, id = Number(s.id)
  if (ctx.object.demuxer !== 'mov' || s.codec_name !== 'aac' || s.profile !== 'LC' || t.irregularAac ||
      !Number.isSafeInteger(id) || id <= 0 || num !== 1 || den !== +s.sample_rate || s.start_pts !== 0 ||
      s.initial_padding !== 1024 || t.discarded !== 1 || t.rawFirst !== -1024 || first !== 0 ||
      +s.nb_frames !== count || count < 3 || last.nb_samples !== 1024 || last.pts !== maxPts ||
      last.duration !== 1024 || t.lastDuration !== 1024 || packetEnd < samples || end <= packetEnd ||
      end - samples > Math.ceil(den / 1000)) return
  try {
    const { scale, ticks, rate, duration } = await editInfo(ctx.file, ctx.object, ctx.signal, id)
    // All products are exact integers for v0, these timescales and durations.
    if (scale < 1000 || scale >= den || rate !== den || duration !== packetEnd + 1024 ||
        ticks !== Math.ceil(packetEnd * scale / rate) || end !== Math.round(ticks * rate / scale)) return
    return { samples, packetEnd, declaredEnd: end, scale, ticks }
  } catch { ctx.signal?.throwIfAborted() }
}

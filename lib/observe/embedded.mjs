// Optional, local evidence from the *staged* container. Never transcode to SRT:
// that rewrites markup and timestamps, and cannot prove the original cue bytes.
import { fail, localObject, runMedia, seconds, sourceArgs } from './clock.mjs'
import { ioTime } from './resources.mjs'

const maxUnits = 512 * 1024, maxRows = 12000, maxTracks = 12
const integer = Number.isSafeInteger
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const subtitleFields = 'stream=index,codec_name,codec_tag_string,time_base,nb_frames,start_pts,duration_ts' +
  ':stream_tags=language:stream_disposition=metadata,descriptions' +
  ':packet=stream_index,pts,duration,size,pos,flags,data:packet_side_data=side_data_type'
const chapterFields = 'chapter=time_base,start:chapter_tags=title'

async function probe({ file, meta }, subtitles, chapters, { ffprobe, signal }) {
  const object = await localObject(file, meta.kind, meta)
  if (!['mov', 'matroska'].includes(object.demuxer) || object.ino !== meta.ino ||
      object.dev !== meta.dev || object.changed !== meta.changed) fail()
  const fields = [subtitles && subtitleFields, chapters && chapterFields].filter(Boolean).join(':')
  const data = await runMedia(ffprobe, [...(subtitles ? ['-select_streams', 's', '-show_data'] : []),
    '-show_entries', fields, '-of', 'json=compact=1:sv=replace:svr=\uFFFD', ...sourceArgs(file, object)],
    { signal, maxBytes: 12 * 1024 ** 2, timeout: ioTime(object.bytes) })
  const report = JSON.parse(utf8.decode(data))
  if (subtitles) {
    const ids = new Set(report.streams.map(s => s.index))
    if (ids.size !== meta.embeddedSubtitles || ids.size !== report.streams.length ||
        [...ids].some(id => !integer(id) || id < 0 || !Object.hasOwn(meta.subtitlePackets, id))) fail()
    report.packets = Map.groupBy(report.packets ?? [], p => p.stream_index)
    for (const id of report.packets.keys()) if (!ids.has(id)) fail()
  }
  return report
}

// ffprobe -show_data: 16 bytes per line, grouped in pairs. Never parse the
// printable gutter as hex, even for payloads made entirely of hex characters.
function packetBytes({ data, size, pos, flags }, bytes) {
  const n = Number(size), at = Number(pos)
  if (!integer(n) || n <= 0 || !integer(at) || at < 0 || at + n > bytes ||
      !/^[_K]__?$/.test(flags) || !data.startsWith('\n') || !data.endsWith('\n')) fail()
  if (n > maxUnits * 3 + 2) fail('READ_LIMIT')
  const out = Buffer.alloc(n)
  let offset = 0
  for (const line of data.slice(1, -1).split('\n')) {
    const m = /^([0-9a-f]{8}): ([0-9a-f ]{39})  /i.exec(line)
    if (!m || parseInt(m[1], 16) !== offset) fail()
    const hex = m[2].replaceAll(' ', '')
    if (!hex || hex.length !== 2 * Math.min(16, n - offset)) fail()
    offset += out.write(hex, offset, 'hex')
  }
  if (offset !== n) fail()
  return out
}

function literal(text) {
  if (typeof text !== 'string' || !text || !text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffd]/.test(text)) fail()
  return text
}

// 3GPP TS 26.245: the leading word counts text bytes, not characters. Only
// accept a plain sample or one structurally complete, non-timing style box.
function tx3g(data) {
  const end = 2 + data.readUInt16BE()
  if (end === 2 && data.length === 2) return // clear, not a text cue
  if (end > data.length) fail()
  if (end !== data.length) {
    const tail = data.subarray(end)
    if (tail.length < 10 || tail.readUInt32BE() !== tail.length || tail.toString('latin1', 4, 8) !== 'styl' ||
        tail.length !== 10 + 12 * tail.readUInt16BE(8)) fail()
  }
  return data.subarray(2, end)
}

function clock(base, meta) {
  if (!/^\d+\/\d+$/.test(base)) fail('TIME_UNVERIFIED')
  const [num, den] = base.split('/').map(Number)
  if (![num, den].every(n => integer(n) && n > 0)) fail('TIME_UNVERIFIED')
  return { num, den, origin: (meta.videoClock ?? meta.audioClock).origin }
}

function timestamp(c, tick) {
  if (!integer(tick) || !integer(tick * c.num)) fail('TIME_UNVERIFIED')
  return c.origin[0] === 0 ? tick * c.num / c.den : seconds(c, tick)
}

function subtitle(stream, packets, meta) {
  const { codec_name: codec, index, disposition } = stream
  const mov = meta.demuxer === 'mov'
  const supported = mov ? codec === 'mov_text' && stream.codec_tag_string === 'tx3g' : ['subrip', 'webvtt'].includes(codec)
  if (!supported || disposition?.metadata || disposition?.descriptions) fail('UNSUPPORTED_MEDIA')
  if (!packets?.length || packets.length !== meta.subtitlePackets[index]) fail()
  if (packets.length > (mov ? 2 * maxRows + 1 : maxRows)) fail('READ_LIMIT')
  const c = clock(stream.time_base, meta), events = []
  let earliest = -Infinity, units = 0
  for (const p of packets) {
    if (p.side_data_list?.some(s => codec !== 'webvtt' || !/^WebVTT (ID|Settings)$/.test(s.side_data_type))) fail()
    const raw = packetBytes(p, meta.bytes), bytes = mov ? tx3g(raw) : raw
    const start = timestamp(c, p.pts)
    if (p.pts < earliest) fail('TIME_UNVERIFIED')
    earliest = p.pts
    if (!bytes) continue
    const end = timestamp(c, p.pts + p.duration)
    if (!integer(p.duration) || !(start >= 0 && end > start && end <= meta.duration)) fail('TIME_UNVERIFIED')
    if (mov) earliest += p.duration // a clear must not cut a declared interval short
    const text = literal(utf8.decode(bytes))
    if ((units += text.length) > maxUnits || events.length >= maxRows) fail('READ_LIMIT')
    // Matroska and WebM do not use the same inline WebVTT timestamp convention.
    // Keep the literal markup; never advertise it as a program-time activation.
    events.push({ start, end, text })
  }
  if (!events.length) fail()
  // MOV may count the terminal, zero-duration clear without emitting a packet.
  if (mov && +stream.nb_frames > 0 && +stream.nb_frames !== packets.length) {
    const last = packets.at(-1)
    if (+stream.nb_frames !== packets.length + 1 || !integer(stream.start_pts) || !integer(stream.duration_ts) ||
        last.pts + last.duration !== stream.start_pts + stream.duration_ts) fail()
  }
  const lang = stream.tags?.language
  return { stream: index, codec, kind: 'unknown', events,
    lang: /^[a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|-\d{3})?$/i.test(lang) ? lang : 'und' }
}

function markers(chapters, meta, item) {
  if (chapters?.length !== meta.embeddedChapters) fail()
  // Chapters can stay zero-based even when every packet has been shifted.
  // ffprobe may synthesize end times and flatten editions: expose markers only.
  let prior = -1
  return chapters.map(ch => {
    const c = clock(ch.time_base, meta), start = timestamp(c, ch.start)
    if (c.origin[0] !== 0 || !(start >= 0 && start > prior && start < meta.duration)) fail('TIME_UNVERIFIED')
    prior = start
    return { item, source: 'embedded', start, text: literal(ch.tags?.title) }
  })
}

function reason(error) {
  if (error?.code === 'TIME_UNVERIFIED') return 'time-unverified'
  if (error?.code === 'READ_LIMIT') return 'limited'
  if (error?.code === 'UNSUPPORTED_MEDIA') return 'unsupported'
  return 'unverified'
}

// Return new tracks only. Ingest merges with sidecars through prepareText
// (including its shared limits and masking) before storing or projecting rows.
export async function collectEmbedded(items, plan, options) {
  const captions = [], chapters = [], missing = []
  const used = new Set((plan.captions ?? []).map(t => t.id))
  for (const gap of plan.missing ?? []) used.add(gap.split(':', 1)[0])
  let next = 1, rows = 0, units = 0
  function reserve(list) {
    const size = list.reduce((n, row) => n + row.text.length, 0)
    if (rows + list.length > maxRows || units + size > maxUnits) fail('READ_LIMIT')
    rows += list.length
    units += size
  }
  for (const { main, item, audio } of items) {
    options.signal?.throwIfAborted()
    const { meta } = main, prefix = `item:${item}:embedded-`
    // A second object has its own origin; never borrow the main track's clock.
    if (audio?.meta?.embeddedSubtitles) missing.push(prefix + 'audio-captions:time-unverified')
    if (audio?.meta?.embeddedChapters) missing.push(prefix + 'audio-chapters:time-unverified')
    const sub = prefix + 'captions:', chapter = prefix + 'chapters:'
    const wantSub = meta.embeddedSubtitles > 0 && captions.length < maxTracks && rows < maxRows && units < maxUnits
    const wantCh = meta.embeddedChapters > 0 && meta.embeddedChapters <= maxRows - rows && units < maxUnits
    if (!wantSub && meta.embeddedSubtitles) missing.push(sub + 'limited')
    if (!wantCh && meta.embeddedChapters) missing.push(chapter + 'limited')
    if (!wantSub && !wantCh) continue
    let data
    try { data = await probe(main, wantSub, wantCh, options) }
    catch (err) {
      options.signal?.throwIfAborted()
      if (wantSub) missing.push(sub + reason(err))
      if (wantCh) missing.push(chapter + reason(err))
      continue
    }
    if (wantSub) for (const stream of data.streams) {
      try {
        if (captions.length >= maxTracks) fail('READ_LIMIT')
        const track = subtitle(stream, data.packets.get(stream.index), meta)
        reserve(track.events)
        while (used.has(`S${next}`)) next++
        captions.push({ id: `S${next++}`, item, source: 'embedded', ...track })
      } catch (err) { missing.push(`${sub}${stream.index}:${reason(err)}`) }
    }
    if (wantCh) {
      try {
        const list = markers(data.chapters, meta, item)
        reserve(list)
        chapters.push(...list)
      } catch (err) { missing.push(chapter + reason(err)) }
    }
  }
  options.signal?.throwIfAborted()
  return { captions, chapters, missing }
}

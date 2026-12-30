// A join on one edition and one item clock, not a trust score. References
// name originals the caller can request later; this page delivers no pixels.
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { fail, frameAt, pointAt, seconds, startingAt } from './clock.mjs'
import { movementKind } from './movement.mjs'
import { readText } from './text.mjs'
import { waveWindow } from './wave.mjs'

const untimed = ['title', 'author', 'description', 'body']
const timed = ['chapters', 'captions']
const pageLimit = 22000 // leave room for the tool envelope and continuation

function locate(item, nav, index) {
  const { videoClock: clock, hdr } = item.main.meta
  const pts = pointAt(clock, index), start = seconds(clock, pts)
  return { index, pts, start, end: seconds(clock, pointAt(clock, index + 1)),
    ...(!hdr && { ref: nav.mark({ item: item.item, start }) }) }
}

async function displayWindow(item, { at, span }, nav, signal) {
  const { videoClock: c, videoStart, videoEnd } = item.main.meta
  if (at != null) return at >= videoStart && at < videoEnd
    ? locate(item, nav, frameAt(c, at)) : { gap: 'outside-display' }
  const start = Math.max(span[0], videoStart), end = Math.min(span[1], videoEnd)
  if (!(start < end)) return { gap: 'outside-display' }
  // A held frame intersects the window even when its start predates it.
  // As in timeline, count a change by the PTS of the new frame only.
  const first = frameAt(c, start), stop = startingAt(c, end), from = Math.max(1, startingAt(c, start))
  const { motion } = item.analysis
  let changed = 0, peak
  for (let i = from; i < stop; i++) {
    if ((i - from + 1) % 16384 === 0) await yieldTurn(undefined, { signal })
    if (movementKind(motion, i) === 'still') continue
    changed++
    if (peak == null || motion.score[i] > motion.score[peak]) peak = i
  }
  const indices = [...new Set([first, peak, stop - 1].filter(i => i != null))]
  return { span: [start, end], ...((start > span[0] || end < span[1]) && { partial: true }),
    displayed: stop - first, pairs: stop - from, changed, peakIndex: peak,
    anchors: indices.map(i => locate(item, nav, i)) }
}

function soundWindow(wave, { at, span }) {
  const s = wave.summary
  if (at != null) {
    if (at < s.start || at >= s.end) return { gap: 'outside-audio' }
    // A sub-sample interval can touch two blocks. Request separate bins,
    // take only the containing block and report its actual support, never a
    // fictitious intensity at an instant or a peak outside the request.
    const [row] = waveWindow(wave, at, at + 0.5 / s.sampleRate, 2)
    return { support: row.support ?? [row.start, row.end], peakDb: row.peakDb, rmsDb: row.rmsDb }
  }
  const [row] = waveWindow(wave, ...span, 1)
  if (!row) return { gap: 'outside-audio' }
  const { start, end, support, peakDb, rmsDb, peak, change, samples } = row
  return { span: [start, end], ...((start > span[0] || end < span[1]) && { partial: true }),
    support, samples, peakDb, rmsDb, peak, change }
}

// Open-ended chapter markers are points. Never stretch one to the next chapter,
// bridge a subtitle gap or infer a picture assignment from paragraph order.
function hits(row, { at, span }) {
  if (at != null) return row.start <= at && (row.end == null ? row.start === at : row.end > at)
  return row.start < span[1] && (row.end == null ? row.start >= span[0] : row.end > span[0])
}

function rowLocation(row, item, value, nav) {
  if (value.at?.length > 1) return { slots: value.windows.flatMap((w, i) => hits(row, w) ? [i + 1] : []) }
  if (!value.span || item.kind !== 'video' || item.main.meta.hdr) return
  const { videoClock, videoStart, videoEnd } = item.main.meta
  const t = Math.max(row.start, value.span[0], videoStart)
  if (t < videoEnd && t < value.span[1] && hits(row, { at: t })) {
    const frame = locate(item, nav, frameAt(videoClock, t))
    return { frameStart: frame.start, frameRef: frame.ref }
  }
}

function project(rows, item, value, offset, nav) {
  // Clip only by Unicode point, through the existing masked text reader.
  // A point can cost six JSON units. Reserve at least one row of metadata
  // even for 32 long timestamps and a first row made entirely of controls.
  let room = pageLimit - JSON.stringify(value).length
  const limit = Math.min(2000, Math.floor((room - 750) / 6))
  if (limit < 1) fail('READ_LIMIT')
  const page = readText({ rows }, { offset, limit })
  let next = offset
  for (const row of page.rows) {
    // These rows are filtered by window: their neighbours need not be
    // adjacent in the original track. Do not report a synthetic cue gap.
    delete row.beforeSeconds
    delete row.beforeReversed
    delete row.afterSeconds
    delete row.afterReversed
    // Before issuing references, allow for their bounded suffixes plus
    // source and either 32 slot numbers or a frame location.
    if (room < JSON.stringify(row).length + 192) {
      if (!value.text.length) fail('READ_LIMIT')
      return next
    }
    const ref = nav.mark({ ref: row.ref, field: row.field, item: row.item, start: row.start,
      ...(row.range[0] && { anchor: row.range[0] }) })
    const out = { ...row, source: row.source ?? 'accompanying', ref, ...rowLocation(row, item, value, nav) }
    room -= JSON.stringify(out).length + 1
    if (room < 0) fail('READ_LIMIT')
    value.text.push(out)
    next += row.range[1] - row.range[0]
  }
  return page.next
}

export async function concordance(snapshot, item, view, offset = 0, nav, signal) {
  signal.throwIfAborted()
  const { at, span } = view, image = item.kind === 'image'
  const windows = image ? [] : at ? at.map(t => ({ at: t })) : [{ span }]
  const fields = new Set(), rows = [], captionHits = {}
  for (const t of snapshot.captions ?? []) if (t.item === item.item) captionHits[t.id] = 0
  for (const w of windows) {
    w.chapters = w.captions = 0
    if (item.kind === 'video') w.visual = await displayWindow(item, w, nav, signal)
    if (item.analysis.wave?.summary.aligned) w.audio = soundWindow(item.analysis.wave, w)
  }
  // Count matches independently of what fits this page. A cue spanning
  // multiple requested points is delivered once, even for repeated points.
  let count = 0
  for (const row of snapshot.text.rows) {
    if (++count % 4096 === 0) await yieldTurn(undefined, { signal })
    if (row.item != null && row.item !== item.item) continue
    fields.add(row.field)
    if (untimed.includes(row.field)) {
      if (image) rows.push(row)
      continue
    }
    let matched = false
    for (const w of windows) if (hits(row, w)) {
      w[row.field]++
      matched = true
    }
    if (matched) {
      if (row.track) captionHits[row.track] = (captionHits[row.track] ?? 0) + 1
      rows.push(row)
    }
  }
  const gaps = (snapshot.missing ?? []).filter(code => !code.startsWith('item:') || code.startsWith(`item:${item.item}:`))
  const s = item.analysis?.wave?.summary, hdr = item.main.meta.hdr
  const value = { item: item.item, kind: item.kind, at, span,
    ...(image ? { textScope: 'work-untimed', ...(!hdr && { imageRef: nav.mark({ item: item.item }) }) } : {
      textScope: 'item-clock', windows, captionHits,
      sound: s ? { source: item.audioState, heard: false, aligned: s.aligned, channels: s.channels, sampleRate: s.sampleRate,
        ...(s.aligned ? { offset: s.offset, unit: s.unit } : { gap: 'sync-unverified', audioAxis: 'track' }) }
        : { source: item.audioState, heard: false, gap: item.audioState === 'absent' ? 'no-track' : 'not-measured' },
    }),
    ...(hdr && { framesUnavailable: 'unsupported-hdr' }),
    untimedFields: untimed.filter(f => fields.has(f)),
    noRows: (image ? untimed : timed).filter(f => !fields.has(f)),
    editionGaps: gaps.slice(0, 12), ...(gaps.length > 12 && { moreGapsInCatalog: gaps.length - 12 }),
    matchedRows: rows.length, offset, moreText: false, text: [],
    note: (image ? '原文属全作，不推断与单图对应。' : '仅依时码，不判语义。命中数含续页；无结束章节仅为点。无时码原文按 untimedFields 另读。' +
      (at?.length > 1 ? 'slots 按 at 从 1 计。' : '') +
      (span && item.kind === 'video' ? '变化按新帧起点；anchors 为首、变化峰、末帧去重；frameRef 指交叠起点的显示帧，可早于窗。' : '') +
      (s?.aligned ? '声级按完整声窗（support 可跨界）。' : s ? '音轨未对时，另用 timeline + audioAxis:track。' : '')) +
      '帧仅定位；refs 可分别回查原文、原帧。本页不含本地转写、OCR 或外部上下文；editionGaps 含未分项缺口。' }
  const next = project(rows, item, value, offset, nav)
  value.moreText = next != null
  signal.throwIfAborted()
  return { value, next }
}

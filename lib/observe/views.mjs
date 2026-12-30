import { randomBytes } from 'node:crypto'
import { editionKey } from './edition-key.mjs'
import { fail, verifyObject, verifyEdition } from './ingest.mjs'
import { readFrames } from './visual.mjs'
import { frameAt } from './clock.mjs'
import { readText } from './text.mjs'
import { inspectAudio, transcribeSpan, modelPresent } from './audio.mjs'
import { changes, coverage, explore, guide, programEnd, shots, timeline, trackView } from './navigate.mjs'
import { concordance } from './concordance.mjs'
import { makeBoard } from './board.mjs'

export const texts = ['title', 'author', 'body', 'description', 'chapters', 'captions']
const maps = ['timeline', 'changes', 'shots', 'coverage', 'concordance', 'explore']
export const events = ['change', 'motion', 'cut', 'gradual', 'flash', 'reframe', 'impact', 'inversion', 'continuity']
export const fields = [...texts, 'catalog', 'frames', 'cover', 'levels', 'transcript', ...maps]
const nonce = () => randomBytes(12).toString('base64url')
const check = ok => { if (!ok) fail('INVALID_VIEW') }
const isArray = (v, test) => Array.isArray(v) && v.length > 0 && v.length <= 32 && Array.from(v).every(test)
const number = n => Number.isFinite(n) && n >= 0
const validCrop = crop => isArray(crop, number) && crop.length === 4 && crop[2] > 0 && crop[3] > 0 &&
  crop[0] + crop[2] <= 1 && crop[1] + crop[3] <= 1
const single = list => list?.length === 1 ? list[0] : undefined
const short = value => value?.replace(/[^\p{L}\p{N} ._×/+·%()[\]：，、-]/gu, '').slice(0, 240)

function validate(v) {
  check(v && typeof v === 'object' && !Array.isArray(v))
  const allowed = ['fields', 'at', 'span', 'items', 'tracks', 'refs', 'frames', 'step', 'crop', 'paragraph', 'cursor', 'preview', 'language', 'words', 'bins', 'events', 'clean', 'refine', 'audioAxis', 'audioChannel', 'peaks', 'compact', 'board', 'emphasis', 'picks']
  check(Object.keys(v).every(key => allowed.includes(key)))
  if ('cursor' in v) { check(Object.keys(v).length === 1 && typeof v.cursor === 'string'); return }
  if ('fields' in v) check(isArray(v.fields, f => fields.includes(f)) && new Set(v.fields).size === v.fields.length)
  if ('items' in v) check(isArray(v.items, n => Number.isInteger(n) && n > 0))
  if ('tracks' in v) check(isArray(v.tracks, t => typeof t === 'string' && /^(V1|A1|S[1-9]\d*)$/.test(t)))
  if ('at' in v) check(isArray(v.at, number))
  if ('span' in v) check(isArray(v.span, number) && v.span.length === 2 && v.span[0] < v.span[1])
  if ('paragraph' in v) check(Number.isInteger(v.paragraph) && v.paragraph > 0)
  check(['at', 'span', 'paragraph', 'refs'].filter(k => k in v).length <= 1)
  if ('refs' in v) check(!v.items && !v.tracks && isArray(v.refs, r => typeof r === 'string' && r.length <= 80))
  if ('step' in v) check(v.span && !v.frames && Number.isFinite(v.step) && v.step >= 0.000001)
  if ('frames' in v) check(v.span && ['all', 'starts'].includes(v.frames))
  if ('bins' in v) check(Number.isInteger(v.bins) && v.bins >= 1 && v.bins <= 12 && single(v.fields) === 'timeline')
  if ('compact' in v) check(typeof v.compact === 'boolean' && single(v.fields) === 'timeline')
  if ('audioAxis' in v) check(v.audioAxis === 'track' && !v.crop && ['timeline', 'levels', 'transcript'].includes(single(v.fields)))
  if ('audioChannel' in v) check(Number.isInteger(v.audioChannel) && v.audioChannel >= 1 && v.audioChannel <= 32 &&
    ['levels', 'transcript'].includes(single(v.fields)))
  if ('events' in v) check(single(v.fields) === 'changes' && isArray(v.events, e => events.includes(e)))
  if ('refine' in v) check(single(v.fields) === 'changes' && v.crop && typeof v.refine === 'boolean')
  if ('peaks' in v) check(typeof v.peaks === 'boolean' && v.refine === true && !v.events)
  if ('clean' in v) check(typeof v.clean === 'boolean' && !(v.clean && v.preview))
  if ('preview' in v) check(typeof v.preview === 'boolean')
  if ('words' in v) check(typeof v.words === 'boolean')
  if ('language' in v) check(typeof v.language === 'string' && /^[a-z]{2,3}$/.test(v.language))
  if ('crop' in v) check(validCrop(v.crop))
  if ('picks' in v) check(isArray(v.picks, p => p && typeof p === 'object' && Object.getPrototypeOf(p) === Object.prototype &&
    ('item' in p || 'at' in p) &&
    Object.keys(p).every(k => ['item','at','crop'].includes(k)) &&
    (!('item' in p) || Number.isInteger(p.item) && p.item > 0) && (!('at' in p) || number(p.at)) &&
    (!('crop' in p) || validCrop(p.crop))))
  if ('board' in v) check(typeof v.board === 'boolean' && !(v.board && (v.clean || v.preview === false)))
  if ('emphasis' in v) check(v.board && Number.isInteger(v.emphasis) && v.emphasis >= 1 && v.emphasis <= 6 &&
    v.emphasis <= (v.picks ?? v.refs ?? v.at ?? v.items ?? []).length)
}

// Weak keys ensure disposal of an edition also drops its navigation state. No
// mutable cursor index: re-reading the same cursor always requests the same page.
const readers = new WeakMap()
function navigation(snapshot) {
  snapshot = editionKey(snapshot)
  if (!readers.has(snapshot)) readers.set(snapshot, { cursors: new Map(), locations: new Map(), ids: new Map() })
  const { cursors, locations, ids } = readers.get(snapshot)
  return {
    cursor(page) {
      if (cursors.size >= 16384) fail('INDEX_LIMIT')
      const key = `K-${nonce()}`
      cursors.set(key, page)
      return key
    },
    page(key) { return cursors.get(key) ?? fail('INVALID_CURSOR') },
    locate(id) { return locations.get(id) ?? fail('INVALID_REF') },
    mark(place) {
      const key = JSON.stringify(place)
      if (!ids.has(key)) {
        if (ids.size >= 131072) fail('INDEX_LIMIT')
        const id = `${place.ref ?? 'F'}~${nonce()}`
        locations.set(id, place)
        ids.set(key, id)
      }
      return ids.get(key)
    },
  }
}

export function selectPage(snapshot, args, canImage) {
  const nav = navigation(snapshot)
  let view = args.view ?? {}
  validate(view)
  if (view.board) view = { ...view, preview: true }
  if (view.cursor !== undefined) {
    check(args.action === 'read' && !args.query && !args.scope)
    return nav.page(view.cursor)
  }
  const search = args.action === 'search'
  if (search) check(typeof args.query === 'string' && args.query.trim() && args.query.length <= 512 && !view.fields &&
    (args.scope === undefined || isArray(args.scope, f => texts.includes(f))))
  else check(args.query === undefined && args.scope === undefined)
  const overview = !search && Object.keys(view).every(key => key === 'preview')
  const { items } = snapshot
  const locations = view.refs?.map(nav.locate)
  const frameRefs = locations?.filter(p => !p.ref)
  if (frameRefs?.length) check(frameRefs.length === locations.length)
  const isVisual = items.some(v => v.kind !== 'audio' && !v.main.meta.hdr)
  let chosen = search ? args.scope ?? texts : view.fields
  if (!chosen) {
    if (overview) chosen = ['catalog', ...texts, ...canImage && isVisual ? ['frames'] : []]
    else if (view.paragraph) chosen = ['body']
    else if (locations && !frameRefs.length) chosen = locations.map(p => p.field)
    else chosen = [...!view.tracks || view.tracks.includes('V1') ? ['frames'] : [],
      ...view.tracks?.some(t => t.startsWith('S')) ? ['captions'] : []]
  }
  chosen = [...new Set(chosen)]
  check(chosen.length)
  const wantFrames = chosen.includes('frames'), cover = chosen.includes('cover')
  if ('board' in view) check(wantFrames && !search)
  if (view.emphasis && !view.picks && !view.at && !view.refs) check(view.items.every(i => items[i - 1]?.kind === 'image'))
  if (view.picks) {
    check(!search && wantFrames && chosen.length === 1 &&
      Object.keys(view).every(k => ['fields','picks','clean','preview','board','emphasis'].includes(k)))
    const list = view.picks.map(p => {
      const item = p.item ?? (items.length === 1 ? 1 : undefined)
      if (!item) fail('AMBIGUOUS_ITEM')
      const row = items[item - 1]
      check(row && (row.kind === 'image' && p.at == null || row.kind === 'video' &&
        p.at >= row.main.meta.videoStart && p.at < row.main.meta.videoEnd))
      return { item, start: p.at, crop: p.crop }
    })
    return { chosen, view, visual: { list }, c: null, t: null, f: 0 }
  }
  const map = chosen.find(f => maps.includes(f))
  function duration(item) {
    if (!view.audioAxis) return programEnd(item)
    if (!item.analysis?.wave) fail('NO_AUDIO')
    return trackView(item).summary.end
  }
  if (map) {
    if (map === 'concordance' || map === 'explore') {
      const withFrames = map === 'explore' && wantFrames
      const keys = map === 'concordance' ? ['fields','items','at','span'] : ['fields','items','span']
      if (withFrames) keys.push('board','preview','clean')
      check(!search && chosen.length === (withFrames ? 2 : 1) && Object.keys(view).every(k => keys.includes(k)))
      const item = view.items ? single(view.items) : items.length === 1 ? 1 : undefined
      if (!item) fail('AMBIGUOUS_ITEM')
      const row = items[item - 1]
      check(row)
      if (map === 'concordance') {
        if (row.kind === 'image') check(!view.span && !view.at)
        else check(view.at ? view.at.every(t => t < duration(row)) : view.span && view.span[1] <= duration(row))
      } else {
        check(row.kind === 'video' && row.analysis?.raster)
        const meta = row.main.meta
        check(!view.span || view.span[0] >= meta.videoStart && view.span[1] <= meta.videoEnd)
        // Freeze the sparse suggestion before approval. The arbitrary-PTS
        // reader, not a separate sampler, supplies every requested image.
        const plan = explore(snapshot, row, view.span)
        if (withFrames && plan.at.length) return { chosen, view, item, plan,
          visual: { item, at: plan.at, sampled: true }, c: null, t: null, f: 0 }
        return { chosen, view, item, plan, map, c: null, t: null, f: null }
      }
      return { chosen, view, item, map, c: null, t: null, f: null }
    }
    check(chosen.length === 1 && !search)
    if (map === 'coverage') check(Object.keys(view).length === 1)
    else {
      check(Object.keys(view).every(k => ['fields', 'items', 'crop', 'span', 'bins', 'events', 'refine', 'audioAxis', 'peaks', 'compact'].includes(k)))
      if (map === 'shots') check(!view.crop)
      if (view.items && !single(view.items) || !view.items && items.length !== 1) fail('AMBIGUOUS_ITEM')
      const item = items[(single(view.items) ?? 1) - 1]
      check(item?.analysis)
      const limit = map === 'timeline' ? duration(item) : item.main.meta.duration
      check(!view.span || view.span[1] <= limit)
      check(item.kind === 'video' || map === 'timeline' && !view.crop)
    }
    return { chosen, view, map, item: single(view.items) ?? 1, c: null, t: null, f: null }
  }
  const audio = chosen.filter(f => ['levels', 'transcript'].includes(f))
  if (audio.length) check(audio.length === 1 && chosen.length === 1 && view.span && view.span[1] - view.span[0] <= 60)
  if (view.language || view.words !== undefined) check(audio[0] === 'transcript')
  if (view.preview !== undefined || view.clean !== undefined) check(wantFrames || cover || overview && !isVisual)
  if (cover) check(chosen.length === 1 && !view.at && !view.span && !view.items && !locations && !view.tracks)
  if (cover && !snapshot.cover) fail('MISSING_REQUIRED')
  if (view.crop) check(wantFrames || cover)
  if (view.step || view.frames || frameRefs?.length) check(wantFrames)
  if (frameRefs?.length) check(chosen.length === 1)
  if (view.paragraph) check(chosen.includes('body') && !wantFrames)
  if (view.span && wantFrames) check(view.step || view.frames)
  if (view.items) check(view.items.every(id => items[id - 1]))
  if (view.tracks) for (const t of view.tracks) {
    if ((t === 'V1' && !wantFrames) || (t === 'A1' && !audio.length) || (t.startsWith('S') && !chosen.includes('captions'))) fail('INVALID_TRACK')
  }
  if (view.items?.length > 1 && (!wantFrames || chosen.length > 1 || view.tracks)) fail('AMBIGUOUS_ITEM')
  const timed = view.at || view.span || view.tracks
  let item = single(view.items) ?? (items.length === 1 ? 1 : undefined)
  if (timed && !item) fail('AMBIGUOUS_ITEM')
  const primary = items[item - 1]
  if (view.audioChannel !== undefined) check(view.audioChannel <= (primary?.audio ?? primary?.main)?.meta.channels)
  if (timed) {
    check(primary.kind !== 'image' && (!view.at || view.at.every(t => t < primary.main.meta.duration)) &&
      (!view.span || view.span[1] <= (audio.length ? duration(primary) : primary.main.meta.duration)))
    // Frames exist only on the measured display interval. Program duration may
    // include a lead-in or an audio tail, so check (and later clamp) against
    // the video clock here, before an approval is requested, instead of letting
    // readFrames reject the same span after the user already approved a page.
    if (wantFrames && primary.kind === 'video') {
      const { videoStart, videoEnd } = primary.main.meta
      if (view.at) check(view.at.every(t => t >= videoStart && t < videoEnd))
      if (view.span) {
        check(view.span[0] < videoEnd && Math.min(view.span[1], videoEnd) > Math.max(view.span[0], videoStart))
        if (view.step !== undefined) check(view.span[0] >= videoStart)
      }
    }
  }
  if (wantFrames && primary?.kind === 'audio' && !locations) fail('MISSING_REQUIRED')
  const textFields = chosen.filter(f => texts.includes(f))
  if (locations && !frameRefs.length && !textFields.length && !wantFrames) fail('INVALID_REF')
  if (locations && !frameRefs.length && textFields.length) check(locations.every(p => textFields.includes(p.field)))
  let visual
  if (cover) visual = { list: [{ item: 0 }] }
  if (wantFrames) {
    if (locations) {
      if (locations.some(p => p.ref && (p.start == null || !p.item || items[p.item - 1].kind !== 'video'))) fail('INVALID_REF')
      visual = { list: locations.map(p => ({ item: p.item, start: p.start, crop: view.crop ?? p.crop })) }
    } else if (view.at || view.span) {
      // A video frame query may cover the whole program, including an audio
      // lead-in/tail. The set of frames intersecting [a,b) is unchanged when
      // the span is limited to the measured display interval.
      const span = view.span && primary.kind === 'video'
        ? [Math.max(view.span[0], primary.main.meta.videoStart), Math.min(view.span[1], primary.main.meta.videoEnd)]
        : view.span
      visual = { item, at: view.at, span, step: view.step, all: !!view.frames, starts: view.frames === 'starts' }
    } else if (primary?.kind === 'video') {
      visual = { item, at: guide(primary), sampled: true }
    } else {
      const selected = view.items?.map(id => items[id - 1]) ?? items.filter(p => p.kind !== 'audio' && !(overview && p.main.meta.hdr))
      if (view.items && selected.some(p => p.kind !== 'image')) fail('AMBIGUOUS_ITEM')
      visual = { list: selected.map(p => ({ item: p.item, start: p.main.meta.videoStart })), sampled: !view.items }
    }
  }
  const subs = view.tracks?.filter(t => t.startsWith('S'))
  const text = textFields.length ? { fields: textFields, item, paragraph: view.paragraph, at: view.at, span: view.span,
    tracks: subs?.length ? subs : undefined, refs: locations?.map(p => p.ref), anchors: locations?.map(p => p.anchor),
    query: args.query, limit: 2000 } : undefined
  if (chosen.length === 1 && chosen[0] === 'catalog') check(!timed && !view.items && !view.paragraph)
  return { chosen, overview, view, item, visual, text, audio: audio[0], query: args.query,
    c: chosen.includes('catalog') ? 0 : null, f: visual ? 0 : null, t: text ? 0 : null }
}

function originText(row) {
  return row.source ? row : { ...row, source: 'accompanying' }
}

function catalog(snapshot, start, canImage, asr, trackStart, gapStart) {
  const tracksAll = snapshot.captions ?? [], gaps = snapshot.missing ?? []
  const items = snapshot.items.slice(start, start + 8).map(p => {
    const { width, height, duration, videoStart, videoEnd, audioStart, audioEnd, hdr } = p.main.meta
    const tracks = [...p.kind === 'video' ? ['V1'] : [], ...p.audioState === 'absent' ? [] : ['A1'],
      ...tracksAll.filter(t => t.item === p.item).map(t => t.id)]
    const m = p.main.meta, a = p.analysis, audio = (p.audio ?? p.main).meta
    return { item: p.item, kind: p.kind, quality: short(p.quality), bytes: p.main.size, separateAudioBytes: p.audio?.size,
      width, height, duration, hdr, videoStart, videoEnd,
      ...(p.audio && { programEnd: programEnd(p) }),
      ...(m.hasVideo && { sourceSize: [m.sourceWidth, m.sourceHeight], rotation: m.rotation, sar: m.sar,
        pixelFormat: m.pixelFormat, bitDepth: m.videoDepth, color: [m.colorRange, m.colorSpace, m.colorTransfer, m.colorPrimaries] }),
      ...(m.videoClock && { clock: { timeBase: [m.videoClock.num, m.videoClock.den], origin: m.videoClock.origin,
        firstPts: m.videoClock.first, endPts: m.videoClock.end } }),
      ...(a && { analysis: { video: a.video, timedRows: a.timedRows, indexBytes: a.indexBytes,
        ...(a.wave && { sound: { samples: a.wave.summary.samples, sampleRate: audio.sampleRate, channels: audio.channels,
          decodedSamples: a.wave.summary.decodedSamples, ptsDriftSamples: a.wave.summary.ptsDriftSamples, aacEdit: a.wave.summary.aacEdit,
          layout: short(audio.channelLayout), aligned: a.wave.summary.aligned, heard: false } }) } }),
      ...(m.embeddedSubtitles && { embeddedSubtitleStreams: m.embeddedSubtitles }),
      videoCodec: p.main.meta.videoCodec, audioCodec: (p.audio ?? p.main).meta.audioCodec,
      ...(hdr && { framesUnavailable: 'unsupported-hdr' }),
      audio: p.audioState, audioStart: p.audio ? p.audioOffset : audioStart, audioEnd: p.audio && p.audioOffset != null
        ? a.wave.summary.end : audioEnd, alignment: p.audio && p.audioOffset == null ? 'unverified' : undefined, tracks }
  })
  const available = [...new Set(snapshot.text.rows.map(r => r.field))]
  if (canImage && snapshot.items.some(v => v.kind !== 'audio' && !v.main.meta.hdr)) available.push('frames')
  if (canImage && snapshot.cover) available.push('cover')
  if (snapshot.items.some(p => p.analysis)) available.push('timeline')
  if (snapshot.items.some(p => p.analysis?.raster)) available.push('changes', 'shots', 'explore')
  available.push('coverage', 'concordance')
  if (snapshot.items.some(p => p.audioState !== 'absent')) {
    available.push('levels')
    if (asr) available.push('transcript')
  }
  const captions = tracksAll.slice(trackStart, trackStart + 32).map(t => t.source ? t : { ...t, source: 'accompanying' })
  const missing = gaps.slice(gapStart, gapStart + 64)
  const value = { platform: snapshot.platform, origin: snapshot.origin, locator: snapshot.locator?.slice(0, 16),
    originLocator: snapshot.originLocator?.slice(0, 16), selection: snapshot.selection, manifestVersion: snapshot.manifestVersion?.slice(0, 16),
    part: snapshot.part, published: snapshot.published, count: snapshot.items.length, elapsedMs: snapshot.elapsedMs,
    items, captions, missing, available,
    ...(tracksAll.length > 32 && { captionOffset: trackStart, captionTotal: tracksAll.length }),
    ...(gaps.length > 64 && { missingOffset: gapStart, missingTotal: gaps.length }),
    ...(snapshot.items.some(p => p.analysis) && { navigation: 'explore 查过程与未返线索（可加 frames 同页看图），timeline 看声画与局部，concordance 按 at/span 对照来源；shots 查候选段，changes 查相邻帧，coverage 查缺口 segments.run.at。未知对时用 audioAxis:track，分道用 audioChannel。' }),
    ...(available.includes('frames') && snapshot.text.rows.length && { provenance: '文字按 field、source、ref 定位；画内字按图号和时间或原序定位。随附说法与画面可能不符。' }),
    transcript: asr ? 'configured-not-tested' : 'no-local-model', nativeAudio: false, nativeVideo: false }
  while (items.length > 1 && JSON.stringify(value).length > 14500) items.pop()
  return value
}

// A short random page code alone can collide within a single long batch.
// Step through the space without replacement for this in-memory edition.
// Labels are navigational only. Evidence always binds to the full ref.
const pageCodes = new WeakMap()
async function visualPage(snapshot, page, env, verify) {
  const { visual, f: offset, view } = page
  const code = pageCodes.get(editionKey(snapshot)) ?? randomBytes(2).readUInt16BE()
  pageCodes.set(editionKey(snapshot), (code + 1) & 0xffff)
  const prefix = `${snapshot.version.slice(0, 8)}-${code.toString(16).padStart(4, '0')}`.toUpperCase()
  const common = { ...env.decoders, signal: env.signal, crop: view.crop, preview: view.preview,
    board: view.board, clean: view.board || view.clean, limit: env.imageCount }
  if (!visual.list) {
    const object = snapshot.items[visual.item - 1].main
    await verify(object)
    const result = await readFrames(object.file, object.meta, { ...common, ...visual, offset, labelPrefix: prefix + '-', shareIdentity: true })
    return { frames: result.frames.map(frame => ({ ...frame, item: visual.item })), next: result.next }
  }
  // Only coalesce adjacent entries on this approved page. Never combine
  // merely equal source boxes: even a full-sized explicit crop has its own ref.
  const frames = [], slots = visual.list.slice(offset, offset + common.limit)
  while (frames.length < slots.length) {
    const first = frames.length, { item, start, crop = view.crop } = slots[first]
    const object = item ? snapshot.items[item - 1].main : snapshot.cover
    await verify(object)
    let stop = first + 1
    if (start != null) {
      while (stop < slots.length && slots[stop].item === item && slots[stop].start != null &&
        JSON.stringify(slots[stop].crop ?? view.crop) === JSON.stringify(crop)) stop++
    }
    const group = slots.slice(first, stop)
    const result = await readFrames(object.file, object.meta, { ...common, crop, limit: group.length,
      ...(start == null ? { labelPrefix: `${prefix}-${first + 1}.` } : {
        at: group.map(v => v.start), slots: group.map((_, i) => first + i + 1), labelPrefix: prefix + '-', shareIdentity: true,
      }) })
    if (result.frames.length !== group.length) fail('TIME_UNVERIFIED')
    for (const frame of result.frames) frames.push({ ...frame, item, crop })
  }
  const next = offset + frames.length
  return { frames, next: next < visual.list.length ? next : undefined }
}

async function acousticPage(snapshot, page, env, verify) {
  const item = snapshot.items[page.item - 1]
  if (item.audioState === 'absent') fail('NO_AUDIO')
  const local = page.view.audioAxis === 'track'
  if (!local && item.audioOffset == null) fail('SYNC_UNVERIFIED')
  const object = item.audio ?? item.main
  await verify(object)
  const span = page.view.span, s = local ? trackView(item).summary : item.analysis.wave.summary
  if (span[0] < s.start || span[1] > s.end) fail('AUDIO_GAP')
  const options = { ff: env.decoders.ff, signal: env.signal, span, duration: s.end, audioOffset: local ? 0 : item.audioOffset,
    modelDir: env.modelDir, python: env.python, waveSummary: s,
    language: page.view.language, words: page.view.words, audioChannel: page.view.audioChannel,
    audioClock: { ...object.meta.audioClock, origin: s.origin } }
  const report = await (page.audio === 'levels' ? inspectAudio : transcribeSpan)(object.file, options)
  if (report.events) {
    const length = report.events.reduce((n, v) => n + v.text.length * (v.words ? 2 : 1), 0)
    if (length > 2000 || report.events.length > 64) fail('READ_LIMIT')
  }
  return { ...report, item: page.item, audioAxis: local ? 'track' : 'item', audioChannel: page.view.audioChannel, heard: false }
}

export async function readPage(snapshot, page, env) {
  await verifyEdition(snapshot, env.signal)
  const nav = navigation(snapshot)
  const checked = new Set()
  async function verify(object) {
    if (!checked.has(object)) { await verifyObject(object, env.signal); checked.add(object) }
  }
  const info = { version: snapshot.version.slice(0, 16), overview: page.overview || undefined,
    source: { platform: snapshot.platform, origin: snapshot.origin, part: snapshot.part,
      manifest: snapshot.manifestVersion?.slice(0, 16), label: snapshot.version.slice(0, 8).toUpperCase() } }
  if (page.plan) info.explore = page.plan
  if (page.map) {
    const item = snapshot.items[page.item - 1]
    if (page.map === 'timeline') info.timeline = await timeline(item, page.view, env.signal, snapshot)
    else if (page.map !== 'explore') {
      const result = page.map === 'changes' ? await changes(item, page.view, page.offset, nav, { signal: env.signal, ff: env.decoders?.ff, verify })
        : page.map === 'shots' ? shots(item, page.view, page.offset, nav)
        : page.map === 'concordance' ? await concordance(snapshot, item, page.view, page.offset, nav, env.signal)
        : coverage(snapshot, page.offset, page.until)
      info[page.map] = result.value
      if (result.next != null) info.cursor = nav.cursor({ ...page, offset: result.next, until: result.until })
    }
    await verifyEdition(snapshot, env.signal)
    return { info, images: [] }
  }
  let { t, f, c, trackStart = 0, gapStart = 0 } = page
  if (c !== null) {
    info.catalog = catalog(snapshot, c, env.canImage, await modelPresent(env.modelDir), trackStart, gapStart)
    c += info.catalog.items.length
    trackStart += info.catalog.captions.length
    gapStart += info.catalog.missing.length
    if (c >= snapshot.items.length && trackStart >= (snapshot.captions?.length ?? 0) && gapStart >= (snapshot.missing?.length ?? 0)) c = null
  }
  if (t !== null) {
    const result = readText(snapshot.text, { ...page.text, offset: t })
    info.text = result.rows.map(row => ({ ...originText(row), ref: nav.mark({ ref: row.ref, field: row.field, item: row.item, start: row.start,
      ...(row.range[1] > 2000 && { anchor: row.range[0] }) }) }))
    info.coverage = result.coverage
    if (info.coverage.refs) info.coverage.refs = page.view.refs
    // Keep the query budget (and therefore the search snippets) stable. Only
    // advance by code points actually returned, never by JSON or UTF-16 size.
    // Reserve space for six frame locators, cursor and the host envelope.
    let room = (f === null ? 22500 : 18700) - JSON.stringify(info).length
    if (room < 0) {
      while (room < 0 && info.text.length) room += JSON.stringify(info.text.pop()).length
      if (info.text.length) t += info.text.reduce((n, row) => n + row.range[1] - row.range[0], 0)
      else if (info.catalog) { delete info.text; delete info.coverage }
      else fail('READ_LIMIT')
    } else t = result.next ?? null
  }
  const images = []
  if (f !== null) {
    if (!env.canImage || !env.imageCount) fail('DELIVERY_UNSUPPORTED')
    const result = await visualPage(snapshot, page, env, verify)
    info.visual = page.visual.sampled ? '稀疏导航，未覆盖全部画面' : page.visual.starts ? '仅帧起点落在区间内；空列表不代表屏幕空白'
      : page.visual.all ? '相交显示帧，按页连续' : '仅所列定位'
    if (page.view.clean) info.visual += '；无编号条，按 image 位置核对'
    if (page.view.preview) info.visual += '；预览非原图，精读用 refs 并省略 preview'
    let layout
    if (page.view.board && result.frames.length) {
      const target = page.view.emphasis - f
      layout = await makeBoard(result.frames, env, target > 0 && target <= result.frames.length ? target : undefined)
      if (layout.cells.length !== result.frames.length) fail('INTEGRITY_FAILED')
      images.push(layout.image)
      info.board = layout.board
      info.visual += ' 和 board；按 cell 编号和 box 对时，非空间顺序'
    }
    const added = new Map()
    info.frames = []
    let total = 0
    for (const frame of result.frames) {
      const { data, mediaType, requested, start, end, item, sourceBox, labelHeight } = frame
      const ref = nav.mark({ item, start })
      const crop = frame.crop ?? page.view.crop
      const areaRef = crop && nav.mark({ item, start, crop })
      const identity = areaRef ?? ref
      if (!layout && !added.has(identity)) {
        if (data.length > env.perImage || total + data.length > env.perMessage ||
          Math.max(frame.width, frame.height) > env.maxDimension || frame.width * frame.height > env.maxPixels) {
          if (!images.length) fail('READ_LIMIT')
          break
        }
        if (!env.mediaTypes.includes(mediaType)) fail('DELIVERY_UNSUPPORTED')
        total += data.length
        images.push({ data, mediaType, name: `${frame.label}.${mediaType === 'image/png' ? 'png' : 'jpg'}` })
        added.set(identity, { image: images.length, label: page.view.clean ? undefined : frame.label })
      }
      info.frames.push({ ref, areaRef, item: item || 'cover', requested, start, end, ...added.get(identity), sourceBox, labelHeight,
        ...(start != null && { index: frameAt(snapshot.items[item - 1].main.meta.videoClock, start), pts: frame.pts }),
        ...(layout ? layout.cells[info.frames.length] : page.view.preview && { previewSize: [frame.contentWidth, frame.contentHeight] }) })
    }
    f = info.frames.length === result.frames.length ? result.next ?? null : f + info.frames.length
  }
  if (page.audio) info[page.audio] = await acousticPage(snapshot, page, env, verify)
  if (checked.size) await verifyEdition(snapshot, env.signal)
  if (t !== null || c !== null || f !== null) info.cursor = nav.cursor({ ...page, t, c, f, trackStart, gapStart })
  return { info, images }
}

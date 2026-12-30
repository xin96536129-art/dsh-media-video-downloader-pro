// Local, deterministic text views. The source plan and transport objects never enter the result.
const fields = ['title', 'author', 'description', 'body', 'chapters', 'captions']
const maxUnits = 4 * 1024 * 1024, maxRows = 65536, maxTracks = 128
const positive = n => Number.isSafeInteger(n) && n > 0
const time = n => Number.isFinite(n) && n >= 0
const string = s => typeof s === 'string' && s.length > 0 && s.isWellFormed()
const trackId = s => typeof s === 'string' && /^S[1-9]\d{0,8}$/.test(s)

function check(ok, code = 'INVALID_TEXT_QUERY') {
  if (!ok) throw Object.assign(new Error('Invalid or unsupported text data or selection'), { code })
}

function cue(start, end, text) {
  check(time(start) && time(end) && end > start && string(text), 'INVALID_CAPTIONS')
  return { start, end, text }
}

function timestamp(raw, vtt) {
  const m = /^(?:(\d{2,8}):)?([0-5]\d):([0-5]\d)([.,])(\d{3})$/.exec(raw)
  // cue() rejects malformed cue boundaries. Invalid inline timestamps only
  // disable the extra activation hint; raw literal evidence remains available.
  if (!m || (vtt ? m[4] !== '.' : !m[1])) return
  // Convert only once: adding a fractional second in floating point can move a boundary by one ULP.
  const seconds = Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3])
  return (seconds * 1000 + Number(m[5])) / 1000
}

// Split on blank lines, not individual line breaks within the original cue payload.
function* blocks(source) {
  let start, end
  for (const match of source.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
    if (match[1].trim()) {
      start ??= match.index
      end = match.index + match[1].length
    } else if (start !== undefined) {
      yield source.slice(start, end)
      start = undefined
    }
  }
}

export function parseCaptions(text, format) {
  check(string(text) && typeof format === 'string', 'INVALID_CAPTIONS')
  check(text.length <= maxUnits, 'TEXT_LIMIT')
  const source = text.replace(/^\uFEFF/, '')
  const type = format.toLowerCase().replace(/^\./, '')
  if (type === 'json') {
    let data
    try { data = JSON.parse(source) } catch { check(false, 'INVALID_CAPTIONS') }
    const events = Array.isArray(data) ? data : data?.body
    check(Array.isArray(events) && events.length, 'INVALID_CAPTIONS')
    check(events.length <= maxRows, 'TEXT_LIMIT')
    return events.map(e => Array.isArray(data) ? cue(e?.start, e?.end, e?.text) : cue(e?.from, e?.to, e?.content))
  }
  const vtt = type === 'vtt' || type === 'webvtt'
  check(vtt || type === 'srt', 'UNSUPPORTED_CAPTIONS')
  const parts = blocks(source), events = []
  if (vtt) {
    const header = parts.next().value
    check(header && /^WEBVTT(?:[ \t\r\n]|$)/.test(header) && !header.includes('-->'), 'INVALID_CAPTIONS')
    check(!/X-TIMESTAMP-MAP/i.test(header), 'SYNC_UNVERIFIED')
  }
  for (const block of parts) {
    if (vtt && /^(?:NOTE|STYLE|REGION)(?:[ \t\r\n]|$)/.test(block) && !block.includes('-->')) continue
    const m = /^(?:([^\r\n]+)(?:\r\n?|\n))?[ \t]*(\S+)[ \t]+-->[ \t]+(\S+)(?:[ \t]+[^\r\n]*)?(?:\r\n?|\n)([\s\S]+)$/.exec(block)
    check(m && (!m[1] || (vtt ? !m[1].includes('-->') : /^\d+$/.test(m[1].trim()))) && !/^\s*\d+:.*-->/m.test(m[4]), 'INVALID_CAPTIONS')
    check(events.length < maxRows, 'TEXT_LIMIT')
    const event = cue(timestamp(m[2], vtt), timestamp(m[3], vtt), m[4])
    if (vtt && /<\d/.test(event.text)) event.inlineVtt = true
    events.push(event)
  }
  check(events.length, 'INVALID_CAPTIONS')
  return events
}

// Mask before any search or pagination. A private sentinel per original Unicode point keeps
// positions stable, prevents matches inside a secret and never replaces the original source.
const links = /(?:(?:https?|ftp|file)(?::|%3a|\\u003a)|(?:\/\/|\\\\|%2f%2f)(?=[\w.-]))[^\s<>"'，。！？、]*/gi
const headers = /\b(?:(?:proxy-)?authorization|(?:set-)?cookie|x-api-key|api[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?|xsec_|ms)?token|sessdata|bili_jct|dedeuserid|buvid3|ttwid|sessionid(?:_ss)?|web_session|sig(?:nature)?|x-amz-signature)\\?["']?[ \t]*(?:[:=：]|%3a|%3d)[^\r\n]*(?:(?:\r\n?|\n)[ \t]+[^\r\n]*)*/gi
const bearer = /\bbearer[ \t]+[^\s<>"']+/gi
function mask(text) {
  const hide = part => part.replace(/[^\r\n]/gu, '\0')
  return text.replace(links, hide).replace(headers, hide).replace(bearer, hide)
}

// Sparse UTF-16 checkpoints avoid rescanning a long emoji-bearing paragraph for each page.
const stride = 256
const astral = /[\uD800-\uDBFF]/
function length(text, seek) {
  if (!astral.test(text)) return text.length
  let n = 0, units = 0
  for (const ch of text) {
    if (seek && n % stride === 0) seek.push(units)
    n++
    units += ch.length
  }
  return n
}

export function prepareText(plan) {
  check(plan && typeof plan === 'object', 'INVALID_TEXT')
  const { body, chapters = [], captions = [] } = plan
  check(Array.isArray(chapters) && Array.isArray(captions), 'INVALID_TEXT')
  check(captions.length <= maxTracks, 'TEXT_LIMIT')
  const rows = [], ids = new Set()
  let units = 0
  function add(field, ref, raw, meta) {
    check(string(raw), 'INVALID_TEXT')
    units += raw.length
    check(units <= maxUnits && rows.length < maxRows, 'TEXT_LIMIT')
    // Body is masked before splitting so folded headers cannot leak on a later page.
    const text = field === 'body' ? raw : mask(raw)
    const seek = [], size = length(text, seek)
    rows.push({ field, ref, text, size, ...(seek.length > 1 && { seek }),
      ...(text.includes('\0') && { redacted: true }), ...meta })
  }
  for (const [key, ref] of [['title', 'T1'], ['author', 'A1'], ['description', 'D1']]) {
    if (plan[key] !== undefined && plan[key] !== '') add(key, ref, plan[key])
  }
  if (body !== undefined && body !== '') {
    check(string(body), 'INVALID_TEXT')
    check(body.length <= maxUnits, 'TEXT_LIMIT')
    // Count non-empty lines from one; keep all separators with their preceding paragraph.
    let paragraph = 0
    for (const [raw] of mask(body).matchAll(/[\r\n]*[^\r\n]+[\r\n]*|[\r\n]+/g)) {
      add('body', `P${++paragraph}`, raw, { paragraph })
    }
  }
  for (const [i, chapter] of chapters.entries()) {
    const { start, end, text, item = 1 } = chapter ?? {}
    check(positive(item) && time(start) && (end == null || (time(end) && end > start)), 'INVALID_CHAPTERS')
    add('chapters', `C${i + 1}`, text, end == null ? { item, start } : { item, start, end })
  }
  for (const track of captions) {
    const { id, item = 1, lang = 'und', kind = 'unknown', events } = track ?? {}
    check(trackId(id) && !ids.has(id) && positive(item) && Array.isArray(events), 'INVALID_CAPTIONS')
    check(typeof lang === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(lang) && ['auto', 'manual', 'unknown'].includes(kind), 'INVALID_CAPTIONS')
    ids.add(id)
    for (const [i, event] of events.entries()) {
      const { start, end, text } = cue(event?.start, event?.end, event?.text)
      add('captions', `${id}.${i + 1}`, text, { track: id, event: i + 1, item, lang, kind, start, end,
        ...(event.inlineVtt === true && { inlineVtt: true }) })
    }
  }
  return { rows }
}

function select(index, options) {
  const { fields: wanted = fields, item, tracks, paragraph, refs, at, span, query } = options
  const list = values => Array.isArray(values) && values.length > 0 && values.length <= maxTracks
  check(list(wanted) && wanted.every(f => fields.includes(f)) && new Set(wanted).size === wanted.length)
  check(item === undefined || positive(item))
  check([paragraph, refs, at, span].filter(v => v !== undefined).length <= 1)
  if (query !== undefined) check(string(query) && query.length <= 1024 && query.trim() && !query.includes('\0'))
  if (at !== undefined) check(list(at) && at.every(time))
  if (span !== undefined) check(Array.isArray(span) && span.length === 2 && span.every(time) && span[0] < span[1])
  let rows = index.rows.filter(r => wanted.includes(r.field) && (r.item === undefined || item === undefined || r.item === item))
  const missing = wanted.filter(f => !rows.some(r => r.field === f))
  if (tracks !== undefined) {
    const available = new Set(rows.map(r => r.track))
    check(list(tracks) && tracks.every(id => trackId(id) && available.has(id)), 'INVALID_TRACK')
    rows = rows.filter(r => !r.track || tracks.includes(r.track))
  }
  if (refs !== undefined) {
    const byRef = new Map(rows.map(r => [r.ref, r]))
    check(list(refs) && refs.every(ref => byRef.has(ref)), 'INVALID_REF')
    rows = refs.map(ref => byRef.get(ref))
  }
  if (paragraph !== undefined) {
    rows = rows.filter(r => r.paragraph === paragraph)
    check(positive(paragraph) && rows.length, 'INVALID_PARAGRAPH')
  }
  if (span || at) {
    rows = rows.filter(r => r.start !== undefined)
    check(new Set(rows.map(r => r.item)).size <= 1, 'AMBIGUOUS_ITEM')
  }
  const present = wanted.filter(f => rows.some(r => r.field === f))
  const coverage = {
    missing,
    tracks: [...new Set(rows.filter(r => r.track).map(r => r.track))],
    ...(item !== undefined && { item }), ...(paragraph && { paragraph }), ...(refs && { refs }),
    ...(span && { span }), ...(at && { at }),
  }
  if (query !== undefined) {
    coverage.searched = present
    coverage.notSearched = [...fields.filter(f => !present.includes(f) && !missing.includes(f)), 'frames', 'audio', 'ocr', 'transcript']
    if (wanted.includes('captions')) {
      const other = new Set(index.rows.map(r => r.track).filter(Boolean))
      for (const track of coverage.tracks) other.delete(track)
      if (other.size) coverage.notSearchedTracks = [...other]
    }
  } else coverage.fields = present
  // A chapter with no end is only a marker, not evidence of an inferred duration.
  if (span) rows = rows.filter(r => r.start < span[1] && (r.end === undefined ? r.start >= span[0] : r.end > span[0]))
  if (rows.some(r => r.redacted && (!at || at.some(t => covers(r, t))))) coverage.redacted = true
  return { rows, coverage }
}

function covers(row, point) {
  return row.start <= point && (row.end === undefined ? point === row.start : point < row.end)
}

// Parse only the selected, already masked cue. A VTT activation is neither
// a word boundary nor a replacement for the cue's display interval. Keep
// UTF-16 offsets internal, matching indexOf; refuse matches inside markup.
function vttLookup(row) {
  if (row.redacted || row.text.includes('-->')) return
  const spans = []
  let at = row.start, from = 0
  for (const match of row.text.matchAll(/<[^<>]*>|</g)) {
    if (spans.length >= 4096) return // bound temporary space; fall back to cue time
    if (from < match.index) spans.push({ from, to: match.index, at })
    const tag = match[0]
    if (/^<\d/.test(tag)) {
      const next = timestamp(tag.slice(1, -1), true)
      if (!(next > at && next < row.end)) return
      at = next
    } else if (!/^<\/?(?:c|i|b|u|ruby|rt|v|lang)(?:[.\t ][^<>]*)?>$/.test(tag)) return
    from = match.index + tag.length
  }
  if (at === row.start) return
  if (from < row.text.length) spans.push({ from, to: row.text.length, at })
  return (a, b) => {
    let lo = 0, hi = spans.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (spans[mid].to <= a) lo = mid + 1
      else hi = mid
    }
    const span = spans[lo]
    if (span && a >= span.from && b <= span.to) return span.at
  }
}

// Literal, non-overlapping occurrences. Only consecutive cues on a single track can
// form a phrase together. Keep the original cue references and their separate offsets.
function* selections(rows, { at, query, anchors }, limit) {
  let hit = 0
  for (const requested of at ?? [undefined]) {
    const selected = requested === undefined ? rows : rows.filter(r => covers(r, requested))
    if (query === undefined) {
      for (const [i, row] of selected.entries()) {
        const from = anchors?.[i] ?? 0
        yield { row, from, to: row.size, requested }
      }
      continue
    }
    for (let i = 0; i < selected.length;) {
      let last = i + 1
      while (selected[i].track && selected[last]?.track === selected[i].track &&
        selected[last].event === selected[last - 1].event + 1) last++
      const text = selected.slice(i, last).map(row => row.text).join('')
      // Map consecutive UTF-16 matches incrementally rather than recounting every prefix.
      let base = 0, j = i, units = 0, points = 0
      for (let pos = text.indexOf(query); pos >= 0; pos = text.indexOf(query, pos + query.length)) {
        hit++
        const stop = pos + query.length
        while (base < stop) {
          const row = selected[j], end = base + row.text.length
          if (pos < end) {
            const a = Math.max(0, pos - base), b = Math.min(row.text.length, stop - base)
            const start = points + length(row.text.slice(units, a))
            const finish = start + length(row.text.slice(a, b))
            units = b
            points = finish
            const context = Math.max(0, Math.min(32, Math.floor((limit - finish + start) / 2)))
            yield { row, hit, match: [start, finish], requested, a, b,
              before: pos < base ? selected[j - 1] : undefined, after: stop > end ? selected[j + 1] : undefined,
              from: Math.max(0, start - context), to: Math.min(row.size, finish + context) }
          }
          if (end >= stop) break
          base = end
          units = points = 0
          j++
        }
      }
      i = last
    }
  }
}

function excerpt(row, from, to) {
  const { text, size } = row
  if (from === 0 && to === size) return text
  if (text.length === size) return text.slice(from, to)
  const block = Math.floor(from / stride)
  let pos = row.seek?.[block] ?? 0, begin = 0
  for (let n = block * stride; n < to; n++) {
    if (n === from) begin = pos
    pos += text.codePointAt(pos) > 0xffff ? 2 : 1
  }
  return text.slice(begin, pos)
}

// `offset` counts returned code points for this exact query (including its budget).
// Keep complete events together where possible. Never truncate an oversize single row.
export function readText(index, options = {}) {
  check(index && Array.isArray(index.rows) && options && typeof options === 'object')
  const { offset = 0, limit = 2000 } = options
  check(Number.isSafeInteger(offset) && offset >= 0 && positive(limit))
  const { rows: source, coverage } = select(index, options)
  const rows = []
  let skip = offset, used = 0, lastVtt, lookup
  for (const selection of selections(source, options, limit)) {
    const { row, from, to, requested, hit, match, before, after } = selection
    if (skip >= to - from) { skip -= to - from; continue }
    const a = from + skip, b = Math.min(to, a + limit - used)
    if (rows.length >= 32 || (rows.length && b < to)) return { rows, coverage, next: offset + used }
    const { size, seek, text: raw, inlineVtt, ...meta } = row
    // A literal hit can span a gap, an overlap or even reversed timestamps.
    // Attach both joins so they survive pagination and forward-only reads.
    if (before || after) meta.join = {
      ...(before && { beforeSeconds: row.start - before.end, ...(row.start < before.start && { beforeReversed: true }) }),
      ...(after && { afterSeconds: after.start - row.end, ...(after.start < row.start && { afterReversed: true }) }),
    }
    if (inlineVtt && match) {
      if (row !== lastVtt) { lookup = vttLookup(row); lastVtt = row }
      const activation = lookup?.(selection.a, selection.b)
      if (activation !== undefined) meta.vttActivation = activation
    }
    const text = excerpt(row, a, b).replaceAll('\0', '█')
    rows.push({ ...meta, text, range: [a, b], ...(requested !== undefined && { requested }),
      ...(hit && { hit, match }), ...((a !== from || b !== to) && { partial: true }),
      ...((from > 0 || to < size) && { snippet: true }) })
    used += b - a
    if (b < to) return { rows, coverage, next: offset + used }
    skip = 0
  }
  check(!skip, 'INVALID_OFFSET')
  return { rows, coverage }
}

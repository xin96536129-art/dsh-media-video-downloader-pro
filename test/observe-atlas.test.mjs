import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { readFile, readdir, truncate } from 'node:fs/promises'
import { root, home, harness, original, manifest, participant, cleanup } from './observe-harness.mjs'

after(cleanup)
const { hierarchy } = await import('../lib/observe/atlas.mjs')
const { binEdges } = await import('../lib/observe/clock.mjs')
const { matchingPairs } = await import('../lib/observe/navigate.mjs')
const { rasterLayout, regionComparator } = await import('../lib/observe/planes.mjs')
const { createStore } = await import('../lib/observe/store.mjs')
const skip = ['ffmpeg', 'ffprobe'].some(exe => spawnSync(exe, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
const real = (name, fn) => test(name, { skip: skip && 'requires FFmpeg and ffprobe' }, async t => {
  const h = await harness()
  t.after(h.stop)
  await fn(h)
})
const ff = (args, input) => execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', ...args], {
  input, windowsHide: true, maxBuffer: 16 << 20, timeout: 20000,
})

// Lossless, known sample indices. A marker outside the target but in the same
// tile changes on every frame; a one-level difference changes only at i=29.
const width = 128, height = 64, pixels = width * height
const crop = [40 / width, 8 / height, 8 / width, 8 / height]
async function movie(name, count, paint, extra = [], options = {}) {
  const images = []
  for (let i = 0; i < count; i++) {
    const plane = Buffer.alloc(pixels * 3, 128)
    plane.fill(80, 0, pixels)
    paint(plane, i)
    images.push(plane)
  }
  const out = join(root, name + '.mp4')
  ff(['-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-s', '128x64', '-r', '25', '-i', 'pipe:0', ...extra,
    '-c:v', 'libx264', '-qp', '0', '-bf', '0', '-g', '20', '-threads', '1', '-fps_mode', 'passthrough', out], Buffer.concat(images))
  return manifest(name, { items: [{ kind: 'video', ...await original(name, 'clip.mp4', await readFile(out)) }], ...options })
}
const varied = (p, i) => {
  p[4 * width + 35] = i % 2 ? 255 : 0
  if (i === 29) p[10 * width + 42]++
}
const readMap = (h, id, field, extra) => h.page(id, { fields: [field], ...extra })
const ledger = async (h, id) => (await readMap(h, id, 'coverage')).coverage

test('native RMS ignores padding but counts real alpha, shared chroma, both byte orders and low bits', () => {
  for (const [pixelFormat, bytes, expected] of [
    ['gray10be', [4, 1], 1 / 1023], ['gray10le', [1, 4], 1 / 1023],
    ['bgr0', [0, 0, 0, 255], 0], ['bgra', [0, 0, 0, 255], 0.5],
    ['yuyv422', [0, 0, 255, 255], Math.sqrt(1 / 3)], ['uyvy422', [0, 0, 255, 255], Math.sqrt(1 / 3)],
    ['yuv420p', [0, 0, 0, 255], Math.sqrt(1 / 3)],
  ]) {
    const l = rasterLayout({ sourceWidth: 2, sourceHeight: 1, pixelFormat })
    const a = new DataView(new ArrayBuffer(l.bytes)), b = new DataView(new ArrayBuffer(l.bytes))
    new Uint8Array(b.buffer).set(bytes)
    const score = regionComparator(l, [0, 0, 1, 1], true)(a, b)
    assert.ok(Math.abs(expected - score) < 1e-12, pixelFormat)
  }
})

real('rank a late one-frame signal above continuous weak noise, without losing any chronological pair', async h => {
  const id = await h.ready(await movie('peaks', 64, (p, i) => {
    p[10 * width + 42] += i % 2
    if (i === 55) p[2 * pixels + 11 * width + 44] += 100
  }))
  const opts = { crop, refine: true, peaks: true }
  const first = await readMap(h, id, 'changes', opts)
  assert.match(h.approvals.at(-1), /最强/)
  assert.equal(first.changes.entries.at(-1).index, 24)
  const indices = [55, 56, 1, 2, 3, 4]
  assert.deepEqual(first.changes.peaks.map(e => e.index), indices)
  assert.deepEqual((await ledger(h, id)).pages[0].peakIndices, indices)
  const all = [...first.changes.entries]
  let p = first
  while (p.cursor) {
    p = await h.page(id, { cursor: p.cursor })
    assert.equal(p.changes.peaks, undefined)
    all.push(...p.changes.entries)
  }
  assert.deepEqual(all.map(e => e.index), Array.from({ length: 63 }, (_, i) => i + 1))
  assert.deepEqual((await readMap(h, id, 'changes', { ...opts, span: [0.04, 0.12] })).changes.peaks.map(e => e.index), [1, 2])
  assert.deepEqual((await readMap(h, id, 'changes', { ...opts, crop: [0.5,0,0.25,0.5] })).changes.peaks, [])
  assert.equal((await readMap(h, id, 'changes', { ...opts, crop: [0.25,0,0.25,0.5] })).changes.peaks[0].index, 55)
  const proof = await h.page(id, { refs: [first.changes.peaks[0].areaRef], clean: true })
  assert.equal(proof.frames[0].index, 55)
  assert.deepEqual(proof.frames[0].sourceBox, [40, 8, 8, 8])
  for (const bad of [{ refine: false }, { events: ['motion'] }, { peaks: 'yes' }]) {
    assert.equal((await h.call({ action: 'read', id, view: { fields: ['changes'], ...opts, ...bad } })).code, 'INVALID_VIEW')
  }
})

test('native fractional endpoints are interpolated in ticks, explicit decimals stay decimal', () => {
  for (const num of [1, 1001]) {
    const den = num === 1 ? 30 : 30000
    const c = { num, den, origin: [num * 4, den], end: 12 }
    assert.deepEqual(binEdges([0, 8 * num / den], 8, c), Array.from({ length: 9 }, (_, i) => i * num / den))
  }
  assert.deepEqual(binEdges([0.1, 0.5], 4), [0.1, 0.2, 0.3, 0.4, 0.5])
})

test('hierarchical ROI iterator equals a flat leaf scan, including partial siblings and end boundaries', () => {
  for (const frames of [1, 2, 16, 17, 18, 257, 258, 4104]) {
    const stride = 5, bits = new Uint8Array((frames - 1) * stride)
    for (let i = 0; i < frames - 1; i++) {
      bits[i * stride + 1] = 1
      if (i % 53 === 0 || i + 2 === frames) bits[i * stride + 4] = 32
    }
    const raster = { bits, stride, frames }
    raster.levels = hierarchy(raster)
    const hit = (data, offset) => data[offset + 4] & 32
    for (const from of [1, 2, 16, 17, 32, 255, 256, 4096, frames - 1].filter(i => i >= 1 && i <= frames)) {
      for (const to of [from, Math.min(frames, from + 32), frames]) {
        const expected = []
        for (let j = from; j < to; j++) if (hit(bits, (j - 1) * stride)) expected.push(j)
        assert.deepEqual([...matchingPairs(raster, hit, from, to)], expected)
      }
    }
  }
})

real('machine scan, tile false positives, exact reread and the positions of actual PNG evidence stay distinct', async h => {
  const id = await h.ready(await movie('flash', 40, varied))
  assert.equal(h.approvals.length, 1)
  assert.match(h.approvals[0], /连续分析/)
  const initial = await ledger(h, id)
  assert.deepEqual(initial.pages, [])
  assert.equal(initial.acquired[0].pairs, 39)
  const { catalog } = await readMap(h, id, 'catalog')
  assert.deepEqual(catalog.items[0].sourceSize, [128, 64])
  assert.deepEqual(catalog.items[0].analysis.video.grid, [4, 2])
  assert.equal(catalog.items[0].analysis.video.ptsChecked, 40)
  assert.ok(['changes', 'timeline', 'shots', 'coverage'].every(k => catalog.available.includes(k)))
  h.agent.options.model = 'text'
  const tile = await readMap(h, id, 'changes', { crop })
  const next = await h.page(id, { cursor: tile.cursor })
  assert.deepEqual((await h.page(id, { cursor: tile.cursor })).changes, next.changes)
  assert.deepEqual([...tile.changes.entries, ...next.changes.entries].map(r => r.index), Array.from({ length: 39 }, (_, i) => i + 1))
  const query = { crop, refine: true }
  const { changes, version } = await readMap(h, id, 'changes', query)
  assert.equal(changes.basis, 'source-samples')
  assert.deepEqual(changes.entries.map(r => [r.index, r.previous, r.start, r.end]), [[29, 1.12, 1.16, 1.2], [30, 1.16, 1.2, 1.24]])
  const hit = changes.entries[0]
  assert.deepEqual(hit.box, [0.25, 0, 0.25, 0.5])
  assert.equal((await readMap(h, id, 'changes', { ...query, span: [1.16, 1.2] })).changes.entries.length, 1)
  assert.equal((await readMap(h, id, 'changes', { ...query, span: [0, 1.16] })).changes.entries.length, 0)
  assert.equal(h.saved.size, 0)
  assert.equal((await h.call({ action: 'read', id, view: { refs: [hit.ref] } })).code, 'DELIVERY_UNSUPPORTED')
  h.agent.options.model = 'image'
  const close = await h.page(id, { refs: [hit.areaRef, hit.ref], clean: true })
  assert.equal(close.version, version)
  assert.deepEqual(close.frames.map(f => [f.start, f.sourceBox, f.labelHeight]), [[1.16, [40, 8, 8, 8], 0], [1.16, [0, 0, 128, 64], 0]])
  assert.deepEqual(close.images.map(x => [x.readUInt32BE(16), x.readUInt32BE(20)]), [[8, 8], [128, 64]])
  const page = await readMap(h, id, 'coverage')
  assert.equal(page.coverage.modelReceipt, 'unknown')
  assert.equal(page.coverage.toolResults, 8)
  assert.deepEqual([page.coverage.acquired[0].returned, page.coverage.acquired[0].unreturned], [1, 39])
  await h.page(id, { at: [0] })
  const prior = (await h.page(id, { cursor: page.cursor })).coverage
  assert.equal(prior.toolResults, 8)
  assert.equal(prior.pages.at(-1).frames[0].areaRef, hit.areaRef)
  assert.equal(prior.pages.at(-1).attachments, 2)
  assert.equal((await h.call({ action: 'read', id, view: { fields: ['coverage'] } }, participant())).code, 'NOT_FOUND')
})

real('a held VFR frame overlaps a span without starting there; timestamps and caption overlap are not invented', async h => {
  const sub = await original('vfr', 't.srt', Buffer.from('1\n00:00:00,080 --> 00:00:00,120\nprivate-words\n\n2\n00:00:00,120 --> 00:00:00,240\nother\n'))
  const id = await h.ready(await movie('vfr', 10, (p, i) => { p[10] += i }, ['-vf', 'select=not(between(n\\,2\\,5))'],
    { captions: [{ ...sub, lang: 'en', kind: 'manual' }] }))
  const span = [0.08, 0.16]
  const all = await h.page(id, { span, frames: 'all' })
  assert.deepEqual(all.frames.map(f => [f.start, f.end]), [[0.04, 0.24]])
  const starts = await h.page(id, { span, frames: 'starts' })
  assert.deepEqual(starts.frames, [])
  assert.equal(starts.images.length, 0)
  assert.equal((await readMap(h, id, 'changes', { span })).changes.entries.length, 0)
  const { timeline } = await readMap(h, id, 'timeline', { span, bins: 2 })
  assert.deepEqual(timeline.bins.map(b => [b.displayed, b.pairs, b.timedRows]), [[1, 0, 1], [1, 0, 1]])
  assert.ok(!JSON.stringify(timeline).includes('private-words'))
  const edges = (await readMap(h, id, 'changes', { span: [0.24, 0.32] })).changes.entries
  assert.deepEqual(edges.map(e => [e.index, e.previous, e.start]), [[2, 0.04, 0.24], [3, 0.24, 0.28]])
})

real('a single-frame insert remains reachable, cut filtering keeps both edges, segments are contiguous', async h => {
  const id = await h.ready(await movie('insert', 12, (p, i) => { if (i === 5) p.fill(200, 0, pixels) }))
  const { changes } = await readMap(h, id, 'changes', { events: ['cut'] })
  assert.deepEqual(changes.entries.map(e => [e.index, e.kind, e.cutCandidate]), [[5, 'flash', true], [6, 'flash', true]])
  const { shots } = await readMap(h, id, 'shots')
  assert.deepEqual(shots.entries.map(e => [e.first, e.frames]), [[0, 5], [5, 1], [6, 6]])
  const segment = (await readMap(h, id, 'shots', { span: [0.21, 0.23] })).shots.entries
  assert.deepEqual(segment, [shots.entries[1]])
  assert.equal((await h.page(id, { refs: [segment[0].ref] })).frames[0].start, 0.2)
  const { timeline } = await readMap(h, id, 'timeline', { bins: 12 })
  assert.equal(timeline.bins.reduce((n, b) => n + b.pairs, 0), 11)
  assert.equal(timeline.bins.reduce((n, b) => n + b.changed, 0), 2)
  assert.deepEqual(timeline.bins.filter(b => b.returned).map(b => b.start), [0.2])
  assert.ok((await h.page(id)).frames.some(f => f.index === 5))
})

real('dense shots, gradual transitions and refined paged changes preserve every boundary in order', async h => {
  const id = await h.ready(await movie('cuts', 48, (p, i) => p.fill(i % 2 ? 180 : 50, 0, pixels)))
  const list = async (name, query) => {
    const rows = []
    let page = await readMap(h, id, name, query)
    for (;;) {
      rows.push(...page[name].entries)
      if (!page.cursor) return rows
      page = await h.page(id, { cursor: page.cursor })
    }
  }
  assert.deepEqual((await list('shots')).map(r => r.first), Array.from({ length: 48 }, (_, i) => i))
  assert.deepEqual((await list('changes', { crop, refine: true })).map(r => r.index), Array.from({ length: 47 }, (_, i) => i + 1))
  const fade = await h.ready(await movie('fade', 24, (p, i) => p.fill(40 + 8 * Math.min(14, Math.max(0, i - 4)), 0, pixels)))
  const r = (await readMap(h, fade, 'shots')).shots.entries
  assert.deepEqual(r.map(e => [e.first, e.boundary]), [[0, 'start'], [5, 'gradual-in'], [18, 'gradual-out']])
  assert.equal(r.reduce((n, e) => n + e.frames, 0), 24)
})

real('audio-only navigation and unsynchronized side tracks never invent a common origin', async h => {
  const wav = join(root, 'tone.wav')
  ff(['-f', 'lavfi', '-i', 'sine=f=32:r=8000:d=0.8', '-c:a', 'pcm_s16le', wav])
  const audio = await original('solo', 'tone.wav', await readFile(wav))
  const id = await h.ready(await manifest('solo', { items: [{ kind: 'audio', ...audio }] }))
  const { timeline } = await readMap(h, id, 'timeline', { bins: 4 })
  assert.equal(timeline.sound.heard, false)
  assert.equal(timeline.audio.reduce((n, w) => n + w.samples, 0), 6400)
  const window = (await readMap(h, id, 'timeline', { span: [0.1, 0.5], bins: 4 })).timeline
  assert.deepEqual(window.bins.map(w => w.end), [0.2, 0.3, 0.4, 0.5])
  for (const key of ['samples', 'rmsDb', 'peak', 'edge', 'change', 'silent', 'activeSeconds']) assert.ok(!(key in window.sound))
  assert.equal((await h.call({ action: 'read', id, view: { fields: ['changes'] } })).code, 'INVALID_VIEW')
  await movie('pair', 20, varied)
  const main = await original('solo', 'm.mp4', await readFile(join(root, 'pair.mp4')))
  const pair = await h.ready(await manifest('solo', { items: [{ kind: 'video', ...main, audio }] }))
  const unaligned = (await readMap(h, pair, 'timeline')).timeline
  assert.equal(unaligned.sound.aligned, false)
  assert.equal(unaligned.audioAxis, 'track')
  assert.equal(unaligned.audio, undefined)
  assert.equal((await h.call({ action: 'read', id: pair, view: { fields: ['levels'], span: [0, 0.2] } })).code, 'SYNC_UNVERIFIED')
  const local = { audioAxis: 'track', span: [0.1, 0.3] }
  const { levels } = await readMap(h, pair, 'levels', local)
  assert.deepEqual([levels.samples, levels.audioAxis], [1600, 'track'])
  const separate = (await readMap(h, pair, 'timeline', local)).timeline
  assert.equal(separate.bins, undefined)
  assert.equal(separate.audio.reduce((n, w) => n + w.samples, 0), 1600)
  assert.equal(separate.audioAxis, 'track')
  assert.match(h.approvals.at(-1), /独立音轨时间/)
})

real('aligned audio never imports a pulse from the next sample window or loses a tail beyond the video', async h => {
  await movie('impulse', 25, varied)
  const main = await original('impulse', 'movie.mp4', await readFile(join(root, 'impulse.mp4')))
  for (const [shift, index] of [[0.3, 800], [0.1, 1599]]) {
    const file = `pulse${index}.wav`, out = join(root, file)
    const pcm = Buffer.alloc(16000)
    pcm.writeInt16LE(32000, index * 2)
    ff(['-f', 's16le', '-ar', '8000', '-ac', '1', '-i', 'pipe:0', '-c:a', 'pcm_s16le', out], pcm)
    const audio = await original('impulse', file, await readFile(out))
    const id = await h.ready(await manifest('impulse', { items: [{ kind: 'video', ...main, audio, audioOffset: shift }] }))
    const span = [0.3, 0.4], { levels } = await readMap(h, id, 'levels', { span })
    const { timeline } = await readMap(h, id, 'timeline', { span, bins: 1 })
    for (const row of [levels, timeline.audio[0]]) assert.deepEqual([row.start, row.end, row.samples, row.silent], [0.3, 0.4, 800, true])
    assert.equal(timeline.sound.peak, undefined)
    const full = (await readMap(h, id, 'timeline')).timeline
    assert.equal(full.audio.reduce((n, w) => n + w.samples, 0), 8000)
    assert.equal(full.sound.peak.at, index === 800 ? 0.4 : 0.299875)
    const tail = { span: [1, 1 + shift] }
    assert.equal((await readMap(h, id, 'levels', tail)).levels.samples, shift * 8000)
    assert.ok((await readMap(h, id, 'timeline', tail)).timeline.bins.every(b => b.displayed === 0))
  }
})

real('time-bin boundaries, long irregular clocks and approval locations match the actual positions', async h => {
  const src = await movie('irregular', 180, varied, ['-vf', 'select=not(eq(mod(n\\,3)\\,2))'])
  const id = await h.ready(src)
  const at = [0, 0.04, 0.12, 0.16, 0.24, 0.28, 6.28, 7.12]
  const first = await h.page(id, { at, clean: true })
  assert.deepEqual(first.frames.map(f => f.index), [0, 1, 2, 3, 4, 5])
  const second = await h.page(id, { cursor: first.cursor })
  assert.deepEqual(second.frames.map(f => f.start), [6.28, 7.12])
  assert.match(h.approvals.at(-1), /时间点 6.28,7.12 秒/)
  assert.ok(!h.approvals.at(-1).includes('0,0.04'))
  const { timeline } = await readMap(h, id, 'timeline', { bins: 4, span: [0.12, 0.6] })
  assert.deepEqual(timeline.bins.map(b => [b.start, b.pairs, b.displayed]), [[0.12, 2, 2], [0.24, 2, 2], [0.36, 2, 2], [0.48, 2, 2]])
})

real('a cancelled scan never publishes and invalid requests or denied pages never enter the ledger', async h => {
  const src = await movie('stop', 42, varied)
  const base = h.services.jobs.start
  h.services.jobs.start = options => base({ ...options, run(handle) {
    return options.run({ ...handle, updateProgress(stage) {
      if (stage === 'ANALYZING') queueMicrotask(() => h.jobs.get(handle.id).cancel())
    } })
  } })
  const job = await h.start(src)
  assert.equal((await h.jobs.get(job).done).status, 'killed')
  assert.equal((await h.call({ action: 'read', id: job, view: { fields: ['timeline'] } })).code, 'NOT_FOUND')
  h.services.jobs.start = base
  const id = await h.ready(src)
  for (const view of [{ fields: ['timeline'], bins: 13 }, { fields: ['changes'], at: [0] }, { fields: ['shots'], crop },
    { fields: ['changes'], refine: true }, { fields: ['changes', 'frames'] }, { fields: ['coverage'], items: [1] },
    { fields: ['changes'], events: ['still'] }, { fields: ['timeline'], events: ['cut'] }, { at: [0], clean: true, preview: true }]) {
    assert.equal((await h.call({ action: 'read', id, view })).code, 'INVALID_VIEW')
  }
  const approve = h.services.approval.request
  h.services.approval.request = () => 'denied'
  assert.equal((await h.call({ action: 'read', id, view: { fields: ['changes'], crop, refine: true } })).ok, false)
  h.services.approval.request = approve
  assert.deepEqual((await ledger(h, id)).pages, [])
  const tmp = join(home, 'video-lens-observe-v1')
  const objects = (await readdir(tmp, { recursive: true })).filter(p => /[\\/]object-0$/.test(p))
  assert.equal(objects.length, 1)
  await truncate(join(tmp, objects[0]), 12)
  assert.equal((await h.call({ action: 'read', id, view: { fields: ['timeline'] } })).code, 'INTEGRITY_FAILED')
})

test('retained index accounting rolls back failures and returns capacity after release', async t => {
  const signal = new AbortController().signal
  const store = createStore({ root: join(root, 'quota'), lifetime: signal,
    measureMemory: () => ({ total: 3 * 1024 ** 3, available: 2 * 1024 ** 3 }) })
  t.after(() => store.dispose())
  let done, seq = 0
  const auth = { owner: 'offline-user', revision: signal }
  const jobs = { start({ run }) { const id = `j-${++seq}`; done = run({ id }).done; return id } }
  const load = async (size, error = false) => {
    await store.start({ ...auth, jobs, task: async ({ holdIndex, reserve }) => {
      await reserve(1); holdIndex(size)
      if (error) throw new Error('discard')
      return { status: 'valid' }
    } })
    return done
  }
  const cap = 384 * 1024 * 1024
  assert.equal((await load(cap, true)).status, 'failed')
  const one = await load(cap)
  assert.equal(one.status, 'completed')
  assert.equal((await load(1)).detail, 'INDEX_LIMIT')
  await store.release({ ...auth, id: JSON.parse(one.result).mediaId })
  assert.equal((await load(1)).status, 'completed')
})

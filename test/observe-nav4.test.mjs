import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { root, harness, original, manifest, cleanup } from './observe-harness.mjs'

after(cleanup)
const skip = ['ffmpeg', 'ffprobe'].some(exe => spawnSync(exe, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
const real = (name, fn) => test(name, { skip: skip && 'requires FFmpeg and ffprobe' }, async t => {
  const h = await harness()
  t.after(h.stop)
  await fn(h)
})
const ff = (args, input) => execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', ...args], {
  input, windowsHide: true, maxBuffer: 16 << 20, timeout: 20000,
})

// Small lossless clips with a known change on frame 10 and alternating noise.
const width = 128, height = 64, pixels = width * height
function raw(name, count = 25, paint = (plane, i) => {
  plane[4 * width + 35] = i % 2 ? 255 : 0
  if (i === 10) plane[10 * width + 42]++
}) {
  const images = []
  for (let i = 0; i < count; i++) {
    const plane = Buffer.alloc(pixels * 3, 128)
    plane.fill(80, 0, pixels)
    paint(plane, i)
    images.push(plane)
  }
  const out = join(root, name)
  ff(['-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-s', '128x64', '-r', '25', '-i', 'pipe:0',
    '-c:v', 'libx264', '-qp', '0', '-bf', '0', '-g', '20', '-threads', '1', '-fps_mode', 'passthrough', out], Buffer.concat(images))
  return out
}
async function inbox(name, files, extra = {}) {
  const items = []
  for (const [i, file] of files.entries()) {
    items.push({ kind: 'video', ...await original(name, `${i}-${file.path.split(/[\\/]/).at(-1)}`, await readFile(file.path)) })
  }
  return manifest(name, { items, ...extra })
}
async function allFrames(h, id, view) {
  const frames = []
  let page = await h.page(id, view)
  for (;;) {
    frames.push(...page.frames)
    if (!page.cursor) break
    page = await h.page(id, { cursor: page.cursor })
  }
  return frames
}

real('a program span containing an audio tail returns every display frame; times outside the display fail before approval', async h => {
  const silent = raw('tail-raw.mp4')
  const tail = join(root, 'tail-audio.mp4')
  ff(['-i', silent, '-f', 'lavfi', '-i', 'sine=f=440:r=8000:d=1.2', '-map', '0:v', '-map', '1:a',
    '-c:v', 'copy', '-c:a', 'aac', tail])
  const id = await h.ready(await inbox('tail', [{ kind: 'video', path: tail }]))
  const cat = (await h.page(id, { fields: ['catalog'] })).catalog.items[0]
  assert.equal(cat.videoEnd, 1)
  assert.ok(cat.duration > cat.videoEnd, 'audio extends the program beyond the last display frame')
  const starts = Array.from({ length: 25 }, (_, i) => i * 0.04)

  const all = await allFrames(h, id, { span: [0, cat.duration], frames: 'all', clean: true })
  assert.deepEqual(all.map(f => f.index), Array.from({ length: 25 }, (_, i) => i))
  assert.deepEqual(all.map(f => f.start), starts)
  const onsets = await allFrames(h, id, { span: [0, cat.duration], frames: 'starts', clean: true })
  assert.deepEqual(onsets.map(f => f.index), Array.from({ length: 25 }, (_, i) => i))
  const end = await allFrames(h, id, { span: [0.8, cat.duration], frames: 'all', clean: true })
  assert.deepEqual(end.map(f => f.index), [20, 21, 22, 23, 24])
  const stepped = await h.page(id, { span: [0, cat.duration], step: 0.25, clean: true })
  assert.deepEqual(stepped.frames.map(f => [f.requested, f.index]), [[0, 0], [0.25, 6], [0.5, 12], [0.75, 18]])

  // Times in the audio tail cannot display a frame. They must not request a
  // delivery approval (an INVALID_VIEW after approval is a wasted round trip).
  for (const view of [{ at: [1.1] }, { at: [0.5, 1.1] }, { span: [1.02, cat.duration], frames: 'all' },
    { span: [1.02, cat.duration], frames: 'starts' }]) {
    const before = h.approvals.length
    const result = await h.call({ action: 'read', id, view })
    assert.equal(result.code, 'INVALID_VIEW', JSON.stringify(view))
    assert.equal(h.approvals.length, before, `no approval for ${JSON.stringify(view)}`)
  }
  const ok = await h.page(id, { at: [0.9], clean: true })
  assert.deepEqual(ok.frames.map(f => f.index), [22])

  // The maps keep accepting the same whole-program span.
  const changes = await h.page(id, { fields: ['changes'], span: [0, cat.duration] })
  assert.equal(changes.changes.span[1], cat.duration)
  assert.equal(changes.changes.entries.length, 24)
  const shots = await h.page(id, { fields: ['shots'], span: [0, cat.duration] })
  assert.equal(shots.shots.span[1], cat.duration)
})

real('a video that begins after its audio still answers whole-program frame spans and rejects lead-in times before approval', async h => {
  const silent = raw('lead-raw.mp4')
  const wav = join(root, 'lead.wav')
  ff(['-f', 'lavfi', '-i', 'sine=f=440:r=8000:d=1.0', '-c:a', 'pcm_s16le', wav])
  const lead = join(root, 'lead.mkv')
  // Audio first at 0, video shifted 0.3 s later: the program starts before the picture.
  ff(['-itsoffset', '0.3', '-i', silent, '-i', wav, '-c', 'copy', lead])
  const id = await h.ready(await inbox('lead', [{ kind: 'video', path: lead }]))
  const cat = (await h.page(id, { fields: ['catalog'] })).catalog.items[0]
  assert.equal(cat.videoStart, 0.3)
  assert.equal(cat.videoEnd, 1.3)
  assert.ok(Math.abs(cat.duration - 1.3) < 1e-9)

  const all = await allFrames(h, id, { span: [0, cat.duration], frames: 'all', clean: true })
  assert.deepEqual(all.map(f => f.index), Array.from({ length: 25 }, (_, i) => i))
  assert.equal(all[0].start, 0.3)
  assert.ok(all.every(f => f.start >= cat.videoStart && f.start < cat.videoEnd))
  const starts = await allFrames(h, id, { span: [0.1, cat.duration], frames: 'starts', clean: true })
  assert.equal(starts.length, 25)

  const before = h.approvals.length
  assert.equal((await h.call({ action: 'read', id, view: { at: [0.29] } })).code, 'INVALID_VIEW')
  assert.equal(h.approvals.length, before)
  assert.equal((await h.call({ action: 'read', id, view: { span: [0, cat.duration], step: 0.25 } })).code, 'INVALID_VIEW')
  assert.equal(h.approvals.length, before)
  const first = await h.page(id, { at: [0.3], clean: true })
  assert.deepEqual(first.frames.map(f => [f.index, f.start]), [[0, 0.3]])
})

real('rotated change boxes and refined crop coordinates round-trip to the same source area', async h => {
  const base = raw('rot-raw.mp4', 20, (plane, i) => {
    if (i !== 10) return
    for (let y = 16; y < 44; y++) for (let x = 64; x < 88; x++) {
      plane[y * width + x] = 255
      plane[pixels + y * width + x] = 255
      plane[2 * pixels + y * width + x] = 255
    }
  })
  const turned = join(root, 'rot-270.mp4')
  ff(['-display_rotation:v:0', '-90', '-i', base, '-c', 'copy', turned])
  const id = await h.ready(await inbox('rot', [{ kind: 'video', path: turned }]))
  const cat = (await h.page(id, { fields: ['catalog'] })).catalog.items[0]
  assert.deepEqual([cat.sourceSize, [cat.width, cat.height], cat.rotation], [[128, 64], [64, 128], -90])

  // Source tiles x 64..96, y 0..64 map to display box [0, 0.5, 1, 0.25].
  const full = await h.page(id, { fields: ['changes'] })
  assert.deepEqual(full.changes.entries.map(e => [e.index, e.box, e.tiles]),
    [[10, [0, 0.5, 1, 0.25], 2], [11, [0, 0.5, 1, 0.25], 2]])
  const byBox = await h.page(id, { fields: ['changes'], crop: [0, 0.5, 1, 0.25], refine: true })
  assert.deepEqual(byBox.changes.entries.map(e => e.index), [10, 11])
  assert.deepEqual(byBox.changes.sourceBox, [64, 0, 32, 64])
  assert.equal(byBox.changes.tileAligned, true)

  // A tighter display crop maps through the inverse rotation and still sees
  // the change; the reread area ref must keep that rotated source box.
  const crop = [0.25, 0.5, 0.5, 0.25]
  const tight = await h.page(id, { fields: ['changes'], crop, refine: true })
  assert.deepEqual(tight.changes.entries.map(e => e.index), [10, 11])
  assert.deepEqual(tight.changes.sourceBox, [64, 16, 32, 32])
  assert.equal(tight.changes.tileAligned, false)
  assert.equal(tight.changes.verification, 'sample-mask')
  const [area, frame] = tight.changes.entries[0].areaRef ? [tight.changes.entries[0].areaRef, tight.changes.entries[0].ref] : []
  const proof = await h.page(id, { refs: [area, frame], clean: true })
  assert.deepEqual(proof.frames.map(f => [f.index, f.sourceBox]), [[10, [64, 16, 32, 32]], [10, [0, 0, 128, 64]]])
  assert.deepEqual(proof.images.map(x => [x.readUInt32BE(16), x.readUInt32BE(20)]), [[32, 32], [64, 128]])
})

real('a tile-aligned refine crop reports the tile proof it used; a non-aligned crop still samples the source', async h => {
  const clip = raw('align-raw.mp4', 16, (plane, i) => {
    if (i < 10) return
    for (let c = 0; c < 3; c++) plane[c * pixels + 10 * width + 70] = 255
  })
  const id = await h.ready(await inbox('align', [{ kind: 'video', path: clip }]))
  const aligned = { fields: ['changes'], crop: [0.5, 0, 0.25, 1], refine: true }
  // Source box [64,0,32,64] is exactly two 32x32 tiles; the change hits one.
  const tile = await h.page(id, aligned)
  assert.deepEqual(tile.changes.entries.map(e => [e.index, e.tiles, e.box]), [[10, 1, [0.5, 0, 0.25, 0.5]]])
  assert.equal(tile.changes.tileAligned, true)
  assert.equal(tile.changes.verification, 'tile-proof')
  assert.equal(tile.changes.basis, 'intersecting-tiles')
  assert.match(tile.changes.note, /未重读原件/)
  assert.doesNotMatch(tile.changes.note, /已核原件裁区采样/)
  // The tile proof is exact here, so it matches an unrefined aligned read.
  const plain = await h.page(id, { fields: ['changes'], crop: [0.5, 0, 0.25, 1] })
  assert.deepEqual(tile.changes.entries, plain.changes.entries)
  assert.equal(plain.changes.basis, 'intersecting-tiles')

  // A crop that cuts through tiles must still re-read the native crop samples.
  const cut = await h.page(id, { fields: ['changes'], crop: [0.45, 0, 0.25, 1], refine: true })
  assert.deepEqual(cut.changes.entries.map(e => e.index), [10])
  assert.equal(cut.changes.tileAligned, false)
  assert.equal(cut.changes.verification, 'sample-mask')
  assert.equal(cut.changes.basis, 'source-samples')
  assert.match(cut.changes.note, /已核原件裁区采样/)
  assert.doesNotMatch(cut.changes.note, /未重读原件/)

  // peaks still forces the source-sample pass even on a tile-aligned crop.
  const peaks = await h.page(id, { fields: ['changes'], crop: [0.5, 0, 0.25, 1], refine: true, peaks: true })
  assert.deepEqual(peaks.changes.peaks.map(e => e.index), [10])
  assert.equal(peaks.changes.basis, 'source-samples')
  assert.equal(peaks.changes.verification, 'sample-mask')
  assert.match(peaks.changes.note, /已核原件裁区采样/)
})

real('coverage counts only delivered frames, distinguishes preview/crop, and a cursor freezes the record upper bound', async h => {
  const clip = raw('cover-raw.mp4')
  const sub = await original('cover', 't.srt', Buffer.from('1\n00:00:00,120 --> 00:00:00,320\nhello\n\n2\n00:00:00,500 --> 00:00:00,700\nsecond\n'))
  const id = await h.ready(await inbox('cover', [{ kind: 'video', path: clip }], {
    captions: [{ ...sub, lang: 'en', kind: 'manual' }], body: 'body text',
  }))

  const full = await h.page(id, { at: [0.1], clean: true })
  assert.deepEqual(full.frames.map(f => f.index), [2])
  const preview = await h.page(id, { at: [0.3], preview: true })
  assert.deepEqual(preview.frames.map(f => f.index), [7])
  const crop = await h.page(id, { span: [0.1, 0.2], frames: 'all', crop: [0, 0, 0.5, 0.5], clean: true })
  assert.deepEqual(crop.frames.map(f => f.index), [2, 3, 4])
  assert.ok(crop.frames.every(f => f.areaRef))
  const text = await h.page(id, { fields: ['captions'] })
  assert.equal(text.text.length, 2)
  const timelinePage = await h.page(id, { fields: ['timeline'], bins: 4 })
  const timeline = timelinePage.timeline
  // Frames delivered so far: 2 (full), 7 (preview), 2/3/4 (crop). Distinct = 4.
  const delivered = new Set([2, 7, 3, 4])
  for (const [i, b] of timeline.bins.entries()) {
    const expect = [...delivered].filter(index => {
      const start = index * 0.04, end = start + 0.04
      return start < b.end && end > b.start
    }).length
    assert.equal(b.returned, expect, `bin ${i} returned`)
  }
  await h.page(id, { fields: ['shots'] })
  const fifth = await h.page(id, { at: [0.5], clean: true })
  assert.deepEqual(fifth.frames.map(f => f.index), [12])
  delivered.add(12)

  const first = await h.page(id, { fields: ['coverage'] })
  assert.equal(first.coverage.toolResults, 7)
  const acquired = first.coverage.acquired[0]
  assert.deepEqual([acquired.item, acquired.kind, acquired.frames, acquired.pairs, acquired.returned, acquired.fullNonPreview, acquired.unreturned],
    [1, 'video', 25, 24, 5, 2, 20])
  assert.deepEqual(first.coverage.pages.map(p => p.page), [1, 2, 3, 4, 5, 6])
  assert.equal(first.coverage.pages[0].frames[0].index, 2)
  assert.equal(first.coverage.pages[1].preview, true)
  assert.equal(first.coverage.pages[2].frames.length, 3)
  assert.equal(first.coverage.pages[3].fields[0], 'captions')
  assert.equal(first.coverage.pages[4].fields[0], 'timeline')
  assert.equal(first.coverage.pages[5].fields[0], 'shots')
  assert.ok(first.cursor)
  const rest = await h.page(id, { cursor: first.cursor })
  assert.deepEqual([rest.coverage.toolResults, rest.coverage.pages.map(p => p.page)], [7, [7]])
  assert.equal(rest.cursor, undefined)

  // The ledger grows while the cursor is open; the cursor must keep its own
  // frozen record upper bound until a fresh coverage read is made.
  const later = await h.page(id, { at: [0.9], clean: true })
  assert.deepEqual(later.frames.map(f => f.index), [22])
  const frozen = await h.page(id, { cursor: first.cursor })
  assert.equal(frozen.coverage.toolResults, 7)
  assert.deepEqual(frozen.coverage.pages.map(p => p.page), [7])
  const fresh = await h.page(id, { fields: ['coverage'] })
  assert.equal(fresh.coverage.toolResults, 8)
  assert.equal(fresh.coverage.acquired[0].returned, 6)
  assert.deepEqual(fresh.coverage.pages.map(p => p.page), [1, 2, 3, 4, 5, 6])
  const freshRest = await h.page(id, { cursor: fresh.cursor })
  assert.deepEqual(freshRest.coverage.pages.map(p => p.page), [7, 8])
})

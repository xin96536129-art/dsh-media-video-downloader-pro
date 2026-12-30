import { cleanup, harness, manifest, original, root } from './observe-harness.mjs'
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

after(cleanup)
const { makeBoard } = await import('../lib/observe/board.mjs')
const { labelStrip } = await import('../lib/observe/visual.mjs')
const env = { canImage: true, imageCount: 6, maxDimension: 4096, maxPixels: 2000000,
  mediaTypes: ['image/png', 'image/jpeg'], perImage: 8 << 20, perMessage: 12 << 20, decoders: { ff: 'ffmpeg' } }
const missing = ['ffmpeg', 'ffprobe'].some(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0)
const real = (name, fn) => test(name, { skip: missing && 'requires FFmpeg' }, fn)
const ff = (args, input) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args],
  { windowsHide: true, input, maxBuffer: 16 << 20, timeout: 20000 })
const rgba = input => ff(['-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], input)
function frame(item, width, height, color = [item * 32, 120, 144, 255]) {
  return { item, width, height, sourceBox: [0, 0, width, height], start: null, labelHeight: 0,
    mediaType: 'raw/rgba', label: `1234ABCD-EF07-${item}.1`, data: Buffer.alloc(width * height * 4, Buffer.from(color)) }
}
function cut(pixels, stride, [x, y, width, height]) {
  return Buffer.concat(Array.from({ length: height }, (_, r) => {
    const offset = ((r + y) * stride + x) * 4
    return pixels.subarray(offset, offset + width * 4)
  }))
}

real('RC8 board: mixed ratios, narrow crops, alpha, visible identity strips and exact body rectangles', async () => {
  const frames = [frame(1, 288, 162), frame(2, 162, 288), frame(3, 120, 120), frame(4, 2, 15),
    frame(5, 225, 1), frame(6, 87, 54, [72, 21, 122, 81])]
  const { cells, board, image } = await makeBoard(frames, env)
  assert.equal(image.mediaType, 'image/png')
  assert.deepEqual(board.size, [image.data.readUInt32BE(16), image.data.readUInt32BE(20)])
  const pixels = rgba(image.data), [stride, rows] = board.size
  assert.equal(pixels.length, stride * rows * 4)
  for (const [i, cell] of cells.entries()) {
    const [x, y, w, h] = cell.box, slot = Math.max(114, w)
    assert.equal(cell.label, `${i + 1}-1234ABCD-EF07`)
    assert.deepEqual([cell.image, cell.cell, w, h], [1, i + 1, frames[i].width, frames[i].height])
    assert.deepEqual(cut(pixels, stride, cell.box), frames[i].data)
    const label = cut(pixels, stride, [x - Math.floor((slot - w) / 2), y - cell.labelHeight, slot, cell.labelHeight])
    assert.deepEqual(label, labelStrip([cell], slot, 2))
  }
})

real('RC8 board: the identity is not the thumbnail; duplicate positions share cells, not allowances', async () => {
  const a = { ...frame(1, 200, 100), start: 0, pts: 77 }
  const list = [a, { ...a, requested: .01 }, { ...a, item: 2 }, { ...a, pts: 78, start: .05 },
    { ...a, crop: [0, 0, 1, 1] }, { ...a, crop: [0, 0, .999, 1] }]
  const { cells, board } = await makeBoard(list, env, 2)
  assert.deepEqual(cells.map(t => t.cell), [1, 1, 2, 3, 4, 5])
  assert.equal(board.emphasis, 1)
  assert.equal(new Set(cells.map(t => t.label)).size, 5)
  await assert.rejects(makeBoard(list, { ...env, imageCount: 5 }), { code: 'READ_LIMIT' })
  await assert.rejects(makeBoard(list, { ...env, maxPixels: 4 }), { code: 'READ_LIMIT' })
  await assert.rejects(makeBoard(list, { ...env, maxDimension: 113 }), { code: 'READ_LIMIT' })
  for (const name of ['perImage', 'perMessage']) {
    await assert.rejects(makeBoard(list, { ...env, [name]: 32 }), { code: 'READ_LIMIT' })
  }
})

real('RC8 board: 4+1 spends detail on the chosen slot only; JPEG geometry includes the labels', async () => {
  for (const [width, height] of [[640, 360], [360, 640], [640, 640]]) {
    const list = Array.from({ length: 5 }, (_, i) => frame(i + 1, width, height))
    const { image, board, cells } = await makeBoard(list, env, 5)
    assert.equal(board.emphasis, 5)
    assert.equal(image.mediaType, 'image/jpeg')
    const pixels = rgba(image.data), [w, h] = board.size
    assert.equal(pixels.length, w * h * 4)
    assert.deepEqual(cells[4].previewSize, [width, height])
    for (const [i, { box: [x, y, a, b] }] of cells.entries()) {
      assert.ok(Math.abs(width * b - a * height) <= Math.max(width, height))
      assert.ok(i === 4 || a * b < width * height / 2)
      const offset = ((y + Math.floor(b / 2)) * w + x + Math.floor(a / 2)) * 4
      assert.ok(Math.abs(pixels[offset] - list[i].data[0]) < 6)
    }
  }
})

real('RC8 board: small originals can still pack under a tighter host edge without losing a slot', async () => {
  const list = [frame(1, 240, 120), frame(2, 240, 120)]
  const { image, board, cells } = await makeBoard(list, { ...env, maxDimension: 240, maxPixels: 54000 })
  const [w, h] = board.size
  assert.equal(cells.length, 2)
  assert.ok(w <= 240 && h <= 240 && w * h <= 54000)
  assert.deepEqual([image.data.readUInt32BE(16), image.data.readUInt32BE(20)], board.size)
  for (const { previewSize: [a, b] } of cells) assert.ok(a >= 120 && a <= 240 && Math.abs(a - b * 2) <= 1)
})

test('RC8 board: no delivery, unsupported transparency, malformed labels/data, cancellation and overrun fail closed', async () => {
  const a = frame(1, 200, 200, [12, 8, 40, 10])
  for (const changes of [{ mediaTypes: ['image/jpeg'] }, { canImage: false }, { imageCount: 0 }]) {
    await assert.rejects(makeBoard([a], { ...env, ...changes }), { code: 'DELIVERY_UNSUPPORTED' })
  }
  for (const changes of [{ width: 641 }, { label: 'invalid/path' }, { data: Buffer.alloc(0) }, { mediaType: 'image/png' }]) {
    await assert.rejects(makeBoard([{ ...a, ...changes }], env), { code: 'INTEGRITY_FAILED' })
  }
  await assert.rejects(makeBoard([a, { ...a, data: Buffer.alloc(a.data.length) }], env), { code: 'INTEGRITY_FAILED' })
  await assert.rejects(makeBoard(Array(7).fill(a), env), { code: 'READ_LIMIT' })
  await assert.rejects(makeBoard([a], env, 2), { code: 'INVALID_VIEW' })
  await assert.rejects(makeBoard([a], { ...env, signal: AbortSignal.abort() }), { code: 'CANCELED' })
})

real('RC8 board tool: mixed picks, exact timestamp and crop refs, clean pixels and honest coverage', async t => {
  const h = await harness(); t.after(h.stop)
  h.services.attachments.imageLimits.mediaTypes = ['image/png']
  const file = join(root, 'cuts.mp4')
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=800x480:r=8:d=1', '-vf', 'select=not(between(n\\,2\\,4))',
    '-fps_mode', 'passthrough', '-c:v', 'mpeg4', '-bf', '2', file])
  const video = await original('board', 'movie.mp4', await readFile(file))
  const id = await h.ready(await manifest('board', { items: [{ kind: 'video', ...video }] }))
  const picks = [{ at: .5 }, { at: .49 }, { at: .125, crop: [0, 0, 1, 1] },
    { at: .75 }, { at: .5, crop: [.25, .25, .5, .5] }, { at: 0 }]
  const p = await h.page(id, { board: true, emphasis: 5, picks })
  assert.equal(p.images.length, 1)
  assert.equal(p.board.emphasis, 4)
  assert.deepEqual(p.frames.map(f => f.cell), [1, 1, 2, 3, 4, 5])
  assert.deepEqual(p.frames.map(f => f.requested), picks.map(p => p.at))
  assert.deepEqual(p.frames.map(f => f.start), [.125, .125, .125, .75, .125, 0])
  assert.equal(new Set(p.frames.map(f => f.ref)).size, 3)
  assert.ok(p.frames[2].areaRef && p.frames[4].areaRef && p.frames[2].areaRef !== p.frames[4].areaRef)
  const { coverage } = await h.page(id, { fields: ['coverage'] })
  assert.equal(coverage.acquired[0].preview, 3)
  assert.equal(coverage.acquired[0].fullNonPreview, 0)
  assert.equal(coverage.pages[0].attachments, 1)
  assert.deepEqual(coverage.pages[0].frames.map(f => [f.cell, f.box]), p.frames.map(f => [f.cell, f.box]))
  const detail = p.frames[4]
  assert.deepEqual(detail.sourceBox, [200, 120, 400, 240])
  const before = h.approvals.length
  const clean = await h.page(id, { refs: [detail.areaRef, detail.ref], clean: true })
  assert.equal(h.approvals.length, before + 1)
  assert.equal(clean.board, undefined)
  assert.ok(clean.frames.every(f => f.start === detail.start && f.pts === detail.pts && !f.label && !f.labelHeight && !f.previewSize))
  const master = ff(['-i', file, '-vf', 'select=eq(n\\,1),format=rgba', '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'])
  assert.ok(rgba(clean.images[0]).equals(cut(master, 800, detail.sourceBox)))
  assert.ok(rgba(clean.images[1]).equals(master))
  const empty = await h.page(id, { span: [.2, .4], frames: 'starts', board: true })
  assert.deepEqual(empty.frames, [])
  assert.deepEqual(empty.images, [])
  assert.equal(empty.board, undefined)
})

real('RC8 board tool: cursor scope, page-specific labels, identical thumbnails from distinct album slots and approval failures', async t => {
  const h = await harness(); t.after(h.stop)
  const bytes = ff(['-f', 'lavfi', '-i', 'testsrc=s=144x120', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'])
  const items = []
  for (let i = 1; i <= 3; i++) items.push({ kind: 'image', slot: i, ...await original('album8', `${i}.png`, bytes) })
  const id = await h.ready(await manifest('album8', { items }))
  const limits = h.services.attachments.imageLimits
  limits.maxImagesPerMessage = 1
  const order = [3, 1, 2, 3, 2, 1, 2, 3]
  const p = await h.page(id, { items: order, board: true, emphasis: 3 })
  assert.equal(p.frames.length, 6)
  assert.equal(p.images.length, 1)
  const next = await h.page(id, { cursor: p.cursor })
  assert.equal(p.board.emphasis, 3)
  assert.equal(next.board.emphasis, undefined)
  assert.equal(next.cursor, undefined)
  const both = [...p.frames, ...next.frames]
  assert.deepEqual(both.map(f => f.item), order)
  assert.deepEqual(both.map(f => f.cell), [1, 2, 3, 1, 3, 2, 1, 2])
  assert.equal(new Set(both.map(f => f.label)).size, 5)
  assert.equal(new Set(both.map(f => f.ref)).size, 3)
  const before = h.approvals.length
  for (const view of [{ board: true, clean: true }, { board: true, preview: false }, { board: 1 },
    { board: true, fields: ['catalog'] }, { board: true, items: [1], emphasis: 2 }, { items: [1], emphasis: 1 }]) {
    assert.equal((await h.call({ action: 'read', id, view })).code, 'INVALID_VIEW')
  }
  assert.equal(h.approvals.length, before)
  const saved = h.saved.size
  const approve = h.services.approval.request
  h.services.approval.request = () => 'rejected'
  assert.equal((await h.call({ action: 'read', id, view: { board: true, items: [1, 2] } })).code, 'APPROVAL_REJECTED')
  h.services.approval.request = approve
  limits.maxMessageImageBytes = 32
  assert.equal((await h.call({ action: 'read', id, view: { board: true, items: [2, 1] } })).code, 'READ_LIMIT')
  limits.maxImagesPerMessage = 0
  assert.equal((await h.call({ action: 'read', id, view: { board: true, items: [2, 1] } })).code, 'DELIVERY_UNSUPPORTED')
  assert.equal(h.saved.size, saved)
  assert.equal((await h.page(id, { fields: ['coverage'] })).coverage.toolResults, 2)
})

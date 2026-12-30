import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, root } from './observe-harness.mjs'

after(cleanup)
const { inspectMedia, readFrames } = await import('../lib/observe/visual.mjs')
const { page } = await import('../lib/observe/clock.mjs')
const { scanWave } = await import('../lib/observe/wave.mjs')

const missing = ['ffmpeg', 'ffprobe'].some(exe => spawnSync(exe, ['-version'], { windowsHide: true }).error?.code === 'ENOENT')
const real = (name, fn) => test(name, { skip: missing && 'requires FFmpeg and ffprobe' }, fn)
const local = name => join(root, name)
const ff = (args, input) => {
  const r = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', ...args],
    { windowsHide: true, maxBuffer: 64 << 20, input, timeout: 60_000 })
  assert.equal(r.status, 0, 'fixture generation failed')
  return r.stdout
}
const probe = (file, entries, stream) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries,
  ...(stream === undefined ? [] : ['-select_streams', String(stream)]), '-of', 'json', file],
{ windowsHide: true, maxBuffer: 64 << 20 }))
const stream = (file, type) => probe(file, 'stream=index,codec_type,time_base,start_pts,duration_ts,nb_frames,initial_padding,sample_rate')
  .streams.find(s => s.codec_type === type)
const frames = (file, index) => probe(file, 'frame=pts,duration,pkt_duration,nb_samples', index).frames ?? []
const packets = (file, index) => probe(file, 'packet=pts,flags', index).packets ?? []
const decode = (data, codec) => spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', '-f', 'image2pipe',
  '-c:v', codec, '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'],
{ input: data, windowsHide: true, maxBuffer: 64 << 20 }).stdout
const read = (file, meta, query = {}) => readFrames(file, meta,
  { ff: 'ffmpeg', ffprobe: 'ffprobe', limit: 6, labelPrefix: 'F4-', ...query })

const av = (seconds, extra = []) => ['-f', 'lavfi', '-i', `testsrc2=s=96x64:r=10:d=${seconds}`, '-f', 'lavfi', '-i',
  `sine=f=440:d=${seconds}:r=44100`, '-c:v', 'mpeg4', '-q:v', '3', '-bf', '0', '-c:a', 'aac', '-b:a', '64k', '-shortest', ...extra]

real('AAC priming and MP4 edit-list trims: the audio clock starts at the decoded presentation time', async () => {
  ff([...av(1), local('aac.mp4')])
  ff([...av(1), local('aac.mkv')])
  ff([...av(5), local('aac5.mp4')])
  ff(['-ss', '0.4', '-i', local('aac.mp4'), '-c', 'copy', local('cut.mp4')])
  ff(['-ss', '0.4', '-i', local('aac5.mp4'), '-c', 'copy', local('aac5_cut.mp4')])
  // Audio-only AAC: a long MP4 trimmed in the middle of an access unit, and
  // an MKV whose encoder priming is only declared by initial_padding.
  ff(['-f', 'lavfi', '-i', 'sine=f=440:d=5:r=44100', '-c:a', 'aac', '-b:a', '64k', local('long.m4a')])
  ff(['-ss', '0.4', '-i', local('long.m4a'), '-c', 'copy', local('long_cut.m4a')])
  ff(['-f', 'lavfi', '-i', 'sine=f=440:d=1:r=44100', '-c:a', 'aac', '-b:a', '64k', local('one.m4a')])
  ff(['-f', 'lavfi', '-i', 'sine=f=440:d=1:r=44100', '-c:a', 'aac', '-b:a', '64k', local('one.mkv')])
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=96x64:r=10:d=1', '-c:v', 'mpeg4', '-bf', '0', local('video.mkv')])
  ff(['-i', local('video.mkv'), '-itsoffset', '0.3', '-i', local('one.m4a'), '-c', 'copy', local('delayed.mkv')])
  ff(['-itsoffset', '0.3', '-i', local('video.mkv'), '-i', local('one.m4a'), '-c', 'copy', local('advanced.mkv')])

  const expectedRanges = {
    'aac.mp4': [0, 1, 0, 1], 'aac.mkv': [0, 1, 0, 1], 'cut.mp4': [0, 0.6, 0, 0.6],
    'aac5_cut.mp4': [0, 4.6, 0, 4.6], 'delayed.mkv': [0, 1, 0.3, 1.3], 'advanced.mkv': [0.3, 1.3, 0, 1],
  }
  for (const [name, range] of Object.entries(expectedRanges)) {
    const file = local(name)
    const meta = await inspectMedia(file, { kind: 'video', ffprobe: 'ffprobe' })
    const a = stream(file, 'audio'), v = stream(file, 'video')
    const af = frames(file, a.index), vf = frames(file, v.index), ap = packets(file, a.index)
    // Independent truth: the first *decoded* frame is the audible start. The
    // raw packet timeline starts earlier because of AAC priming/edit preroll.
    assert.ok(ap[0].pts < af[0].pts, name + ': fixture must exercise a trimmed start')
    assert.equal(meta.audioClock.first, af[0].pts, name + ': audio clock must follow the decoded start')
    assert.equal(meta.videoClock.first, vf[0].pts, name + ': video start must stay at its packet start')
    assert.equal(meta.videoClock.count, vf.length, name + ': video frame count')
    const expectEnd = a.duration_ts > 0 ? a.start_pts + a.duration_ts
      : af.at(-1).pts + (af.at(-1).duration ?? af.at(-1).pkt_duration)
    assert.equal(meta.audioClock.end, expectEnd, name + ': audio end in container ticks')
    assert.deepEqual([meta.videoStart, meta.videoEnd, meta.audioStart, meta.audioEnd], range, name + ': displayed ranges')
    assert.equal(meta.duration, Math.max(range[1], range[3]), name + ': program duration')
  }
  // Audio-only inputs (no videoClock): the same presentation start holds.
  for (const [name, end] of [['long_cut.m4a', 4.6], ['one.mkv', 1]]) {
    const file = local(name)
    const meta = await inspectMedia(file, { kind: 'audio', ffprobe: 'ffprobe' })
    const a = stream(file, 'audio'), af = frames(file, a.index), ap = packets(file, a.index)
    assert.ok(ap[0].pts < af[0].pts, name + ': fixture must exercise a trimmed start')
    assert.equal(meta.audioClock.first, af[0].pts)
    assert.equal(meta.audioStart, 0)
    assert.equal(meta.audioEnd, end)
    assert.equal(meta.audioClock.end, af.at(-1).pts + (af.at(-1).duration ?? af.at(-1).pkt_duration))
  }
  // The decoded-audio reader is aligned with this clock, not just the metadata:
  // a cut file whose edit list has many discarded preroll packets and a
  // partially trimmed first kept packet must scan without AUDIO_GAP.
  const file = local('aac5_cut.mp4')
  const meta = await inspectMedia(file, { kind: 'video', ffprobe: 'ffprobe' })
  const wave = await scanWave({ main: { file, meta }, audioState: 'embedded' }, { ff: 'ffmpeg' })
  const s = wave.summary
  assert.deepEqual([s.start, s.end, s.firstPts, s.endPts, s.samples], [0, 4.6, 0, 202860, 202860])
  assert.ok(s.decodedSamples >= s.samples && s.decodedSamples - s.samples < 1024)
})

real('a large transparent video is read as lossless PNG; an opaque large video stays JPEG', async () => {
  ff(['-f', 'lavfi', '-i', 'color=red@0.5:s=1600x800:r=1:d=1,format=rgba', '-c:v', 'ffv1', '-frames:v', '1', local('alpha.mkv')])
  ff(['-f', 'lavfi', '-i', 'color=red:s=1600x800:r=1:d=1,format=yuv420p', '-c:v', 'ffv1', '-frames:v', '1', local('opaque.mkv')])
  const alpha = local('alpha.mkv')
  const am = await inspectMedia(alpha, { kind: 'video', ffprobe: 'ffprobe' })
  assert.equal(am.pixelFormat, 'bgra')
  assert.ok(am.width * am.height > 1_200_000, 'fixture must be in the large-view JPEG range')
  const [transparent] = (await read(alpha, am, { at: [0] })).frames
  assert.equal(transparent.mediaType, 'image/png')
  assert.equal(transparent.contentWidth, am.width)
  const pixels = decode(transparent.data, 'png')
  assert.equal(pixels.length, transparent.width * transparent.height * 4)
  const alphaAt = (x, y) => pixels[((transparent.labelHeight + y) * transparent.width + x) * 4 + 3]
  assert.deepEqual([alphaAt(0, 0), alphaAt(am.width - 1, transparent.contentHeight - 1)], [127, 127])
  const [clean] = (await read(alpha, am, { at: [0], clean: true })).frames
  assert.ok(decode(transparent.data, 'png').subarray(transparent.labelHeight * transparent.width * 4)
    .equals(decode(clean.data, 'png')), 'the default view must keep the exact RGBA pixels')
  const opaque = local('opaque.mkv')
  const om = await inspectMedia(opaque, { kind: 'video', ffprobe: 'ffprobe' })
  assert.equal(om.pixelFormat, 'yuv420p')
  const [flat] = (await read(opaque, om, { at: [0] })).frames
  assert.equal(flat.mediaType, 'image/jpeg')
})

real('long variable-rate run tables and one-frame clips keep exact display boundaries', async () => {
  const vfr = local('vfr.mkv')
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=64x48:r=25:d=6', '-vf', "settb=1/1000,setpts='(N*23+mod(N*N,13))/TB'",
    '-fps_mode', 'passthrough', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '40', '-bf', '2', vfr])
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=64x48:r=10:d=0.1', '-frames:v', '1', '-c:v', 'mpeg4', '-q:v', '2', local('one.mp4')])
  const meta = await inspectMedia(vfr, { kind: 'video', ffprobe: 'ffprobe' })
  const c = meta.videoClock
  const list = frames(vfr, 0).map(f => f.pts)
  assert.equal(list.length, 150)
  assert.deepEqual([c.count, c.first, c.end], [150, list[0], list.at(-1) + frames(vfr, 0).at(-1).duration])
  assert.ok(!c.runs && c.points.length === 150, 'more than 64 distinct interval runs must use the compact point table')
  const sec = i => list[i] * c.num / c.den
  // Independent binary search over presentation ordinals (not rounded seconds).
  const pick = time => { let lo = 0, hi = list.length; while (lo < hi) { const mid = (lo + hi) >>> 1; if (sec(mid) <= time) lo = mid + 1; else hi = mid } return lo - 1 }
  for (const i of [0, 1, 75, 149]) {
    for (const [time, expected] of [[sec(i), i], [sec(i) + 1e-7, i],
      ...(i + 1 < list.length ? [[(sec(i) + sec(i + 1)) / 2, i]] : []),
      ...(i ? [[sec(i) - 1e-7, pick(sec(i) - 1e-7)]] : [])]) {
      const [f] = page(meta, { at: [time], limit: 6, labelPrefix: 'F4-' }).frames
      assert.equal(f.pts, list[expected])
      assert.equal(f.start, sec(expected))
      assert.equal(f.end, expected + 1 < list.length ? sec(expected + 1) : c.end * c.num / c.den)
    }
  }
  const raw = ff(['-noautorotate', '-i', vfr, '-map', '0:v:0', '-vf', 'format=rgba', '-fps_mode', 'passthrough',
    '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'])
  const frameBytes = meta.width * meta.height * 4
  for (const i of [0, 75, 149]) {
    const [f] = (await read(vfr, meta, { at: [sec(i)], clean: true })).frames
    assert.ok(decode(f.data, 'png').equals(raw.subarray(i * frameBytes, (i + 1) * frameBytes)), 'wrong pixels at ' + i)
  }
  // One frame is a valid, self-contained interval [0, duration).
  const single = await inspectMedia(local('one.mp4'), { kind: 'video', ffprobe: 'ffprobe' })
  assert.deepEqual([single.videoClock.count, single.videoClock.first, single.videoStart, single.videoEnd], [1, 0, 0, 0.1])
  const [only] = page(single, { at: [0], limit: 6, labelPrefix: 'F4-' }).frames
  assert.deepEqual([only.pts, only.start, only.end], [0, 0, 0.1])
  const [frame] = (await read(local('one.mp4'), single, { at: [0], clean: true })).frames
  const rawOne = ff(['-noautorotate', '-i', local('one.mp4'), '-map', '0:v:0', '-vf', 'format=rgba',
    '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'])
  assert.ok(decode(frame.data, 'png').equals(rawOne))
})

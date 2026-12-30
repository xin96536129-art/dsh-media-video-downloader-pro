import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'

const root = await mkdtemp(join(tmpdir(), 'lens-origin-'))
process.env.DSH_HOME = join(root, 'home')
process.env.VLENS_WORK_DIR = join(root, 'work')
after(() => rm(root, { recursive: true, force: true }))
const { makeOrigin, validOrigin, replayArgs, legacyUrl } = await import('../lib/origin.mjs')
const { createDownloadPlan, bindFfmpeg } = await import('../lib/download-plan.mjs')
const { bindDetails } = await import('../lib/sources/manifest.mjs')

const row = id => ({ id, width:1920, height:1080, size:12000, url:'https://cdn.invalid/private' })
const dy = () => ({ source:'douyin', awemeId:'7123456789012345678', videos:[row('dy:high:1080'),row('dy:orig:1081')] })
const bili = () => ({ source:'bilibili', bvid:'BV1Aa2Bb3Cc4', page:2, cid:123, videos:[row('80'),row('81')],
  audios:[{ id:'1', role:'dubbed' },{ id:'2', role:'main' }], covers:[{ id:'cover' }] })
const save = (info, plan, kind='video') => makeOrigin({ url:info.webpage, info, plan, item:{ kind } })
const replay = (origin, info) => createDownloadPlan(info, replayArgs(JSON.parse(JSON.stringify(origin)), info))

test('Douyin: preserve original, tolerate URL rotation, reject substitution and duplicate IDs', () => {
  const info = dy()
  const origin = save(info, createDownloadPlan(info, { variantId:'dy:orig:1081' }))
  assert.equal(origin.url, 'https://www.douyin.com/video/7123456789012345678')
  assert.doesNotMatch(JSON.stringify(origin), /private|dy:orig|cdn/)
  info.videos.reverse()[0].url = 'https://cdn.invalid/new'
  assert.equal(replay(origin, info).video.url, info.videos[0].url)
  info.videos[0].size++
  assert.throws(() => replay(origin, info), /变化/)
  info.videos.unshift(row('dy:orig:1081'))
  assert.throws(() => replay(origin, info), /不唯一/)
  info.videos.splice(0,2)
  assert.throws(() => replay(origin, info), /缺失/)
  assert.throws(() => replay(origin, { ...dy(), awemeId:'7123456789012345679' }), /不符/)
})

test('Bili: a multi-output plan yields independent exact video and audio plans', () => {
  const info = bili()
  const plan = createDownloadPlan(info, { pick:{ videoId:'81', audioId:'2', audioMp3:true, cover:true } })
  const video = save(info, plan), audio = save(info, plan, 'audio')
  assert.match(video.url, /\?p=2$/)
  info.audios.reverse()
  const v = replay(video, info), a = replay(audio, info)
  assert.deepEqual([v.video.id,v.audio.id,v.audioFormat,v.artwork.covers.length], ['81','2','',0])
  assert.deepEqual([a.video,a.audio.id,a.audioFormat,a.artwork.covers.length], [null,'2','mp3',0])
  assert.throws(() => replay({ ...audio, spec:{ ...audio.spec, format:'m4a' } }, info), /变化/)
  assert.throws(() => replay(video, { ...info, cid:124 }), /不符/)
  info.audios[0].role = 'dubbed'
  assert.throws(() => replay(audio, info), /变化/)
  assert.throws(() => replay(video, info), /变化/)
})

test('Bili split: cannot reproduce a standalone video, can reproduce the original audio', () => {
  const info = bili()
  const plan = bindFfmpeg(createDownloadPlan(info, { variantId:'81', audioId:'2' }), null)
  assert.equal(save(info, plan), null)
  const a = replay(save(info, plan, 'audio'), info)
  assert.deepEqual([a.video,a.audio.id,a.audioFormat], [null,'2','m4a'])
})

test('XHS: canonical public work only; reject malformed and overcomplete disk records', () => {
  const info = { source:'xhs', noteId:'abcdef0123456789abcdef01', videos:[row('xhs:origin')] }
  const origin = save(info, createDownloadPlan(info))
  assert.equal(replay(origin, info).video.id, 'xhs:origin')
  for (const bad of [null, {}, { ...origin, extra:1 }, { ...origin, url:origin.url + '?extra=1' },
    { ...origin, url:'https://example.invalid/' }, { ...origin, key:'../' },
    { ...origin, spec:{ ...origin.spec, audio:'bad' } }, { ...origin, spec:{ ...origin.spec, extra:1 } }]) {
    assert.equal(validOrigin(bad), false)
    assert.throws(() => replayArgs(bad, info), /无效/)
  }
})

test('yt-dlp: only confirmed YouTube pages; detect changed audio language even with identical IDs', () => {
  const id = 'abc1234_X-Y'
  const raw = { id, extractor_key:'Youtube', formats:[
    { format_id:'137', width:1920, height:1080, vcodec:'avc1', acodec:'none', ext:'mp4' },
    { format_id:'140', vcodec:'none', acodec:'aac', language:'en', ext:'m4a' },
  ] }
  const info = bindDetails({ source:'ytdlp', id, webpage:`https://youtu.be/${id}`, hasAudio:true,
    videos:[{ ...row('137'), merge:true }] }, raw)
  const plan = createDownloadPlan(info,{ variantId:'137' })
  const v = save(info, plan), a = save(info, createDownloadPlan(info,{ mode:'audio' }), 'audio')
  assert.equal(replay(v, info).video.audioId, '140')
  assert.equal(replay(a, info).soundTrack.id, '140')
  raw.formats[1].language = 'fr'
  assert.throws(() => replay(v, info), /变化/)
  assert.throws(() => replay(a, info), /变化/)
  info.webpage = 'https://youtu.be.example.invalid/' + id
  assert.equal(save(info, plan), null)
})

test('legacy IDs are unambiguous manual hints, not arbitrary embedded numbers', () => {
  assert.equal(legacyUrl('视频[7123456789012345678] [1080P].mp4'), 'https://www.douyin.com/video/7123456789012345678')
  assert.equal(legacyUrl('标题 P2[BV1Aa2Bb3Cc4_P2] [1080P].mp4'), 'https://www.bilibili.com/video/BV1Aa2Bb3Cc4?p=2')
  assert.equal(legacyUrl('abcdef0123456789abcdef01'), 'https://www.xiaohongshu.com/explore/abcdef0123456789abcdef01')
  assert.equal(legacyUrl('demo [aBC-12def_G] [1080p].webm'), 'https://www.youtube.com/watch?v=aBC-12def_G')
  assert.equal(legacyUrl('demo [aBC-12def_G][7123456789012345678].mp4'),'')
  assert.equal(legacyUrl('abcdef0123456789abcdef01.webp'), 'https://www.xiaohongshu.com/explore/abcdef0123456789abcdef01')
  for (const text of ['标题7123456789012345678.mp4','[7123456789012345678][BV1Aa2Bb3Cc4]','[123]']) assert.equal(legacyUrl(text),'')
})

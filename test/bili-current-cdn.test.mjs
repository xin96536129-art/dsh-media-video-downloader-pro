import assert from 'node:assert/strict'
import { test } from 'node:test'

const { biliManifest, verifyWeakPin } = await import('../lib/sources/bili.mjs')
const bvid = 'BV' + '1'.repeat(10)
const source = { bvid, aid: 11, cid: 101, part: 1, expected: 30 }
const nav = { isLogin: false, vipStatus: 0, wbi_img: { img_url: 'a'.repeat(32) + '.png', sub_url: 'b'.repeat(32) + '.png' } }
const media = name => `https://fixture.bilivideo.com/${name}?sig=fixture`
const video = id => ({ id, width: id >= 80 ? 1280 : 852, height: id >= 80 ? 720 : 480,
  frameRate: '30', codecid: 7, codecs: 'avc1.64001F', bandwidth: 1000000, baseUrl: media('v' + id) })
const audio = () => ({ id: 30280, codecs: 'mp4a.40.2', bandwidth: 128000, baseUrl: media('a') })
const formats = [{ quality: 127, codecs: ['avc1.64001F'] }, { quality: 80, codecs: ['avc1.64001F'] }, { quality: 32, codecs: ['avc1.64001F'] }]

function response(ids) {
  return { quality: 32, accept_quality: [127, 80, 32], timelength: 30000, support_formats: formats,
    dash: { duration: 30, video: ids.map(video), audio: [audio()], dolby: { type: 0, audio: null }, flac: { display: false, audio: null } } }
}

test('anonymous Bilibili: missing advertised tiers are each probed, never skipped in one batch', async () => {
  const calls = []
  const signed = async (endpoint, params) => {
    assert.equal(endpoint, 'playurl'); calls.push(params.qn)
    return response(params.qn === 127 ? [32] : [80, 32])
  }
  const manifest = await biliManifest(signed, source, nav, true)
  assert.deepEqual(calls, [127, 80])
  assert.equal(manifest.selected.id, 80)
})

test('anonymous Bilibili: a tier still absent after its own probe is not silently promised', async () => {
  const calls = []
  const signed = async (endpoint, params) => {
    assert.equal(endpoint, 'playurl'); calls.push(params.qn)
    return response([32])
  }
  const manifest = await biliManifest(signed, source, nav, true)
  assert.deepEqual(calls, [127, 80])
  assert.ok(manifest.videos.every(row => row.id === 32))
  assert.equal(manifest.selected.id, 32)
})

test('anonymous Bilibili: a missing advertised codec does not discard an available quality tier', async () => {
  const calls = []
  const signed = async (endpoint, params) => {
    assert.equal(endpoint, 'playurl'); calls.push(params.qn)
    const row = response([80, 32])
    row.support_formats = [{ quality: 80, codecs: ['avc1.64001F', 'hev1.1.6.L120.90'] }, { quality: 32, codecs: ['avc1.64001F'] }]
    return row
  }
  const manifest = await biliManifest(signed, source, nav, true)
  assert.deepEqual(calls, [127])
  assert.equal(manifest.selected.id, 80)
})

test('access-marked anonymous Bilibili: a missing codec remains a strict failure', async () => {
  const calls = []
  const signed = async (endpoint, params) => {
    assert.equal(endpoint, 'playurl'); calls.push(params.qn)
    const row = response([80, 32])
    row.accept_quality = [80, 32]
    row.support_formats = [{ quality: 80, need_login: false, codecs: ['avc1.64001F', 'hev1.1.6.L120.90'] }, { quality: 32, codecs: ['avc1.64001F'] }]
    return row
  }
  await assert.rejects(biliManifest(signed, source, nav, true), { code: 'QUALITY_UNVERIFIED' })
  assert.deepEqual(calls, [127, 80])
})

test('access-marked anonymous Bilibili: a missing whole tier is not converted into a lower tier', async () => {
  const calls = []
  const signed = async (endpoint, params) => {
    assert.equal(endpoint, 'playurl'); calls.push(params.qn)
    const row = response([32])
    row.accept_quality = [80, 32]
    row.support_formats = [{ quality: 80, need_login: false, codecs: ['avc1.64001F'] }, { quality: 32, codecs: ['avc1.64001F'] }]
    return row
  }
  await assert.rejects(biliManifest(signed, source, nav, true), { code: 'QUALITY_UNVERIFIED' })
  assert.deepEqual(calls, [127, 80])
})

test('PCDN weak validator changes are rejected on both complete 200 and ranged 206 paths', () => {
  const weakA = 'W/"a"', weakB = 'W/"b"'
  assert.doesNotThrow(() => verifyWeakPin(undefined, {}))
  assert.doesNotThrow(() => verifyWeakPin(undefined, { weakTag: weakA }))
  assert.doesNotThrow(() => verifyWeakPin(weakA, { weakTag: weakA }))
  assert.throws(() => verifyWeakPin(weakA, { weakTag: weakB }), { code: 'INTEGRITY_FAILED' })
  assert.throws(() => verifyWeakPin(weakA, {}), { code: 'INTEGRITY_FAILED' })
})

test('malformed support_formats is a safe quality failure, not a TypeError', async () => {
  for (const support_formats of [null, {}, 'not-an-array']) {
    const signed = async () => ({ ...response([32]), support_formats })
    await assert.rejects(biliManifest(signed, source, nav, true), { code: 'QUALITY_UNVERIFIED' })
  }
})

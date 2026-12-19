/**
 * 离线测试：多平台画质候选的统一模型、yt-dlp 全变体展开、下载选择。
 * 不联网、不依赖真实平台。
 */
import {
  buildYtdlpVariants, chooseVariantByPreset, codecName, codecRank, findPickedVideo, hasVideoPick, heightLabel, qualityFileTag,
} from '../lib/engines/quality.mjs'
import { parseFrameRate } from '../lib/engines/media-meta.mjs'
import { extractVideos as extractXhsVideos } from '../lib/engines/xhs.mjs'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

let passed = 0
function ok(cond, msg) { if (!cond) throw new Error(msg); passed += 1; console.log('  ✓ ' + msg) }

ok(codecRank('avc1.640028') === 0 && codecRank('hev1.1.6') === 1 && codecRank('vp09.00') === 2 && codecRank('av01.0') === 3, 'codecRank：AVC > HEVC > VP9 > AV1')
ok(codecName('avc1.640028') === 'H.264' && codecName('hev1.1.6') === 'H.265' && codecName('av01.0') === 'AV1', 'codecName 映射')
ok(heightLabel(4320) === '8K' && heightLabel(2880) === '5K' && heightLabel(2160) === '4K' && heightLabel(1440) === '2K' && heightLabel(1080) === '1080P' && heightLabel(720) === '720P', 'heightLabel 分辨率标签（含 8K/5K）')

const info = {
  formats: [
    { format_id: 'audio', vcodec: 'none', acodec: 'mp4a', ext: 'm4a' },
    { format_id: 'h264-1080-30', height: 1080, width: 1920, fps: 30, vcodec: 'avc1.640028', acodec: 'none', ext: 'mp4', filesize: 1000 },
    { format_id: 'hevc-1080-30', height: 1080, width: 1920, fps: 30, vcodec: 'hev1.1.6', acodec: 'none', ext: 'mp4', filesize: 800 },
    { format_id: 'av1-1080-30', height: 1080, width: 1920, fps: 30, vcodec: 'av01.0', acodec: 'none', ext: 'mp4', filesize: 600 },
    { format_id: 'avc-1080-60', height: 1080, width: 1920, fps: 60, vcodec: 'avc1.64002a', acodec: 'none', ext: 'mp4', filesize: 2000 },
    { format_id: 'avc-1080-60-copy', height: 1080, width: 1920, fps: 60, vcodec: 'avc1.64002a', acodec: 'none', ext: 'mp4', filesize: 1900 },
    { format_id: 'av1-720-60', height: 720, width: 1280, fps: 60, vcodec: 'av01.0', acodec: 'none', ext: 'mp4', filesize: 400 },
    { format_id: 'avc-720-30', height: 720, width: 1280, fps: 30, vcodec: 'avc1.4d', acodec: 'none', ext: 'mp4', filesize: 300 },
    { format_id: 'muxed-480', height: 480, width: 854, fps: 30, vcodec: 'avc1.4d', acodec: 'mp4a', ext: 'mp4', filesize: 200 },
  ],
}
const variants = buildYtdlpVariants(info)
ok(variants.length === 7, 'yt-dlp 逐高度保留：纯视频优先，但该高度只有 muxed 时不被丢弃（6 变体 + muxed 480p）')
ok(variants[0].id === 'avc-1080-60' && variants[0].fps === 60 && variants[0].group === 'ytdlp:1080', '同分辨率内 60fps 优先为推荐项，id=format_id')
ok(variants[0].groupLabel === '1080P' && variants[0].merge === true, '统一分组键与 groupLabel；纯视频流 merge=true')
ok(variants.filter((v) => v.height === 1080).map((v) => `${v.fps}/${v.codec}`).join(',') === '60/H.264,30/H.264,30/H.265,30/AV1', '同分辨率内按 fps↓ → codec 兼容度排序')
ok(variants.some((v) => v.id === 'av1-720-60') && variants.some((v) => v.id === 'avc-720-30'), '保留 720P 的独立 fps/codec 变体')
ok(!variants.some((v) => v.id === 'avc-1080-60-copy'), '相同 fps+codec+ext 的重复格式只保留体积更大的一个')
ok(variants.some((v) => v.id === 'muxed-480' && v.merge === false && v.height === 480), '混合站点：1080p 只有 muxed 时该高度仍保留，且 merge=false')
ok(variants.every((v) => v.group && v.groupLabel && v.qn === v.height), '每个候选都有 group / groupLabel / qn')

const muxed = buildYtdlpVariants({ formats: [{ format_id: 'm1', height: 720, fps: 30, vcodec: 'avc1', acodec: 'mp4a', ext: 'mp4', filesize: 100 }] })
ok(muxed.length === 1 && muxed[0].merge === false, '只有音视频合流格式时 merge=false')
ok(buildYtdlpVariants({ formats: [] }).length === 0, '无有效格式返回空')

ok(hasVideoPick({ videoId: 'x' }) && hasVideoPick({ videoQn: 720 }) && !hasVideoPick({ videoId: '', videoQn: null }), 'hasVideoPick 兼容 videoId / 旧 videoQn')
ok(findPickedVideo(variants, { videoId: 'hevc-1080-30' }).id === 'hevc-1080-30', 'findPickedVideo 优先精确 videoId（可区分同分辨率不同编码）')
ok(findPickedVideo(variants, { videoQn: 720 }).id === 'av1-720-60', '旧 pick.videoQn 回退选中该高度首个推荐项')
ok(findPickedVideo(variants, { videoQn: 900 }).height === 720, '旧 pick.videoQn 找不到精确高度时取不高于该档的推荐项')
ok(findPickedVideo([], {}) === null && findPickedVideo(variants, {}).id === variants[0].id, '无选择时回退首项；空列表返回 null')
ok(findPickedVideo(variants, { videoId: 'not-exist' }) === null && findPickedVideo(variants, { videoQn: 300 }) === null, '显式 videoId / videoQn 未命中时失败关闭返回 null（不静默换变体）')

ok(chooseVariantByPreset(variants, 'highest', '')?.id === variants[0].id, 'preset highest：取推荐顺序首项')
ok(chooseVariantByPreset(variants, 'hd', '')?.height === 720 && chooseVariantByPreset(variants, 'sd', '')?.height === 480, 'preset hd/sd：按上限选首个不高于上限的档位')
ok(chooseVariantByPreset(variants, 'sd', 'hevc-1080-30')?.id === 'hevc-1080-30', '显式 variantId 优先（可用于访问超过 preset 上限的档位）')
ok(chooseVariantByPreset(variants, 'fhd', 'missing') === null && chooseVariantByPreset([], 'highest', '') === null, '未知 variantId / 空列表返回 null')
ok(chooseVariantByPreset(variants.filter((v) => v.height === 1080), 'sd', '') === null, 'preset 上限无满足档位时返回 null（不静默升级）')
ok(qualityFileTag({ groupLabel: '1080P 高清', fps: 60, codec: 'H.265' }) === '1080P 高清 60fps H.265'
  && qualityFileTag({ label: 'a/b:c', fps: 0, codec: 'H.264' }) === 'a b c H.264'
  && qualityFileTag({ groupLabel: '1080P', fps: 30, codec: 'H.264', bandwidth: 2150000 }) === '1080P 30fps H.264 2150kbps',
  'qualityFileTag 生成无非法字符的质量后缀（带带宽区分同编码不同码率）')

ok(parseFrameRate('30/1') === 30 && parseFrameRate('60/1') === 60 && parseFrameRate('0/0') === 0 && parseFrameRate('') === 0, 'parseFrameRate 解析 ffprobe 帧率分数')
ok(parseFrameRate('30000/1001') === 29.97, 'parseFrameRate 处理 NTSC 非整数帧率')

const xhsNote = {
  video: {
    consumer: { originVideoKey: 'origin-video-key' },
    media: {
      stream: {
        h264: [{ height: 1080, width: 1920, masterUrl: 'https://x/h264-1080', backupUrls: ['https://x/h264-1080-b'], avgBitrate: 2000000, size: 1000 }],
        h265: [{ height: 1080, width: 1920, masterUrl: 'https://x/h265-1080', avgBitrate: 1500000, size: 800 }],
        av1: [{ height: 720, width: 1280, masterUrl: 'https://x/av1-720', avgBitrate: 700000, size: 400 }],
        h266: [{ height: 720, width: 1280, masterUrl: 'https://x/h266-720', avgBitrate: 600000, size: 350 }],
      },
    },
  },
}
const xv = extractXhsVideos(xhsNote)
ok(xv[0].id === 'xhs:origin' && xv[0].url === 'https://sns-video-bd.xhscdn.com/origin-video-key' && xv[0].qn === 9999, '小红书：优先提供 originVideoKey 原画候选（qn=9999，避免匹配低档回退）')
ok(xv.filter((v) => v.group === 'xhs:1080').map((v) => v.codec).join(',') === 'H.264,H.265', '小红书：同分辨率保留全部编码（不再丢弃 HEVC/AV1）')
ok(xv.filter((v) => v.group === 'xhs:720').map((v) => v.codec).join(',') === 'AV1,H.266', '小红书：720P 的 AV1/H.266 变体保留并按编码偏好排序')
ok(xv.every((v) => v.id && v.group && v.groupLabel), '小红书：每个候选有唯一 id/group/groupLabel')
ok(extractXhsVideos({ video: { media: { stream: {} } } }).length === 0, '小红书：无 stream 时安全返回空')
ok(extractXhsVideos({ video: { consumer: { originVideoKey: 'only-key' }, media: { stream: {} } } }).length === 0, '小红书：只有 originVideoKey 而无 stream 时不会误造视频（避免图文被当视频）')
ok(findPickedVideo(xv, { videoQn: 480 }) === null, '小红书原画 qn=9999 不会劫持低档 videoQn 回退（无满足档返回 null）')

const xhsVertical = extractXhsVideos({
  video: {
    media: { stream: { h264: [{ width: 1080, height: 1920, masterUrl: 'https://x/vert', avgBitrate: 3000000, size: 1000 }] } },
  },
})
ok(xhsVertical[0]?.height === 1080 && xhsVertical[0]?.qn === 1080 && xhsVertical[0]?.groupLabel === '1080P'
  && chooseVariantByPreset(xhsVertical, 'fhd', '')?.id === xhsVertical[0].id
  && chooseVariantByPreset(xhsVertical, 'sd', '') === null,
  '竖屏小红书 1080×1920 以短边 1080 作为档位：fhd 命中、sd 无满足档返回 null')

const ytdlpVertical = buildYtdlpVariants({
  formats: [{ format_id: 'vert', width: 1080, height: 1920, fps: 60, vcodec: 'avc1.640028', acodec: 'none', ext: 'mp4', filesize: 100 }],
})
ok(ytdlpVertical[0]?.height === 1080 && ytdlpVertical[0]?.groupLabel === '1080P'
  && chooseVariantByPreset(ytdlpVertical, 'fhd', '')?.id === 'vert' && chooseVariantByPreset(ytdlpVertical, 'sd', '') === null,
  '竖屏 yt-dlp 1920×1080 以短边 1080 标记/按 preset 选择，不再误判为 1920P')

const readEngine = (name) => readFileSync(fileURLToPath(new URL(`../lib/engines/${name}`, import.meta.url)), 'utf8')
const engineSrc = {
  bili: readEngine('bili.mjs'), xhs: readEngine('xhs.mjs'), douyin: readEngine('douyin.mjs'),
  index: readFileSync(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8'),
}
ok(engineSrc.bili.includes('const wantsVideo = hasVideoPick(pick)')
  && engineSrc.xhs.includes('const wantsVideo = hasVideoPick(pick) && Boolean(info.videos?.length)')
  && engineSrc.douyin.includes('const wantsVideo = hasVideoPick(pick) && Boolean(info.videos?.length)')
  && engineSrc.index.includes('if (hasVideoPick(pick))')
  && engineSrc.index.includes('video = findPickedVideo(list, pick)'),
  '所有引擎的视频选择 gate 支持 videoId-only pick，并复用 findPickedVideo')
ok(engineSrc.index.includes('ffprobePathCache = null'), '更新设置时清空 ffprobe 路径缓存')
// 输出模板由 ytdlp-transfer.test.mjs 执行并检查真实参数，不依赖入口的源码布局。
const mixed = buildYtdlpVariants({ formats: [1080, 720, 480].map(width => ({
  width, height: 1920, format_id: String(width), vcodec: 'avc1', acodec: 'none', fps: 30,
})) })
ok(mixed.map(f => f.height).join(',') === '1080,720,480' && !mixed.some(f => f.merge), '同高竖片逐条按短边分组，静音源不请求不存在的音轨')
ok(chooseVariantByPreset(mixed, 'hd').id === '720', '竖屏 HD 精确命中短边')
ok(!chooseVariantByPreset([{height: 0}, {height: 'bad'}, {qn: 80}, {height: -2}], 'sd'), '未知高度或平台编号不能当作低清分辨率')
ok(!chooseVariantByPreset(mixed, 'typo'), '非法预设不升级到最高画质')
ok(buildYtdlpVariants({ formats: [{ ...info.formats[1], height: 480 }, info.formats.at(-1)] })[0].id === 'muxed-480', '没有独立音轨时同档优先有声格式')

console.log(`\n=== 通过 ${passed} 项 ===`)

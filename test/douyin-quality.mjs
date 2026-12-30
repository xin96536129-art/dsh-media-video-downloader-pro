/**
 * 离线测试：抖音画质档位 URL/标签构造（不访问网络）。
 * 真机画质验证见发布记录（ratio=1080p / ratio=default）。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { withPlayRatio, prettyBytes, douyinCandidates } from '../lib/engines/douyin.mjs'
import { createDownloadPlan } from '../lib/download-plan.mjs'

let passed = 0
function ok(cond, msg) { if (!cond) throw new Error(msg); passed += 1; console.log('  ✓ ' + msg) }

const base = 'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc&ratio=720p&line=0'
ok(withPlayRatio(base, '1080p') === 'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc&ratio=1080p&line=0', '保留其它参数、只替换 ratio=1080p')
ok(withPlayRatio(base, 'default') === 'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc&ratio=default&line=0', 'ratio=default 原画地址')
ok(withPlayRatio('https://aweme.snssdk.com/aweme/v1/play/?video_id=abc', '1080p') === 'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc&ratio=1080p', '无 ratio 参数时追加')
ok(withPlayRatio('', '1080p') === '', '空 URL 返回空')
ok(prettyBytes(163830813) === '156.2 MB', 'prettyBytes MB')
ok(prettyBytes(9953570840) === '9.27 GB', 'prettyBytes GB')
ok(prettyBytes(0) === '', 'prettyBytes 0')

const code = readFileSync(fileURLToPath(new URL('../lib/engines/douyin.mjs', import.meta.url)), 'utf8')
ok(code.includes("withPlayRatio(clean, '1080p')") && code.includes("withPlayRatio(clean, 'default')"), '探针包含 1080P 与 default 原画 URL')
for (const size of [0, 1_000_000_000, 1_000_000_001]) {
  let requested
  const row = await douyinCandidates({ video: { width: 3840, height: 2160, play_addr: { url_list: [base] } } }, 'fixture',
    { pinOriginal(url) { requested = url; return size } })
  ok(requested === withPlayRatio(base, 'default') && row.videos.findIndex(v => v.id === 'dy:orig:2160') ===
    (!size ? -1 : size <= 1_000_000_000 ? 0 : 1), `原画按实测体积列出，≤1GB 才默认置顶：${size}`)
}
const info = { source: 'douyin', videos: [{ id: 'A', qn: 1080, label: '高清' }, { id: 'B', qn: 720, label: '分享' }] }
const selected = pick => createDownloadPlan(info, { pick })
ok(selected({ videoId: 'B' }).video.id === 'B' && selected({ videoQn: 720 }).video.id === 'B', '下载按所选 videoId/videoQn 取对应档位（不再固定 videos[0]）')
ok(code.includes('id: `dy:orig:${origQn}`') && code.includes("id: 'dy:high:1080'") && code.includes('id: `dy:share:${origRatioHeight}`')
  && code.includes('const shareQn = usedQn.has(String(origRatioHeight))'), '原画/1080P/分享默认流的 id、group、qn 不因默认 ratio 变化而撞键')
ok(selected({ videoId: 'A' }).quality === '高清' && selected({ videoId: 'B' }).quality === '分享', '多画质下载文件名带质量后缀，避免互相覆盖')
ok(code.includes('label: `${shortSide >= 2160 ? \'4K\'') || code.includes('原画 · ${prettyBytes(originalSize)}'), '画质标签带原画体积')
console.log(`\n=== 通过 ${passed} 项 ===`)

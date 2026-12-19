/**
 * 抖音原生解析：短视频走分享页 SSR（iesdouyin.com），不依赖 yt-dlp 的 msToken。
 *
 * 链路：v.douyin.com 短链 → 跟跳拿 aweme_id → 分享页 HTML
 *      → window._ROUTER_DATA → videoInfoRes.item_list[0]
 *      → video.play_addr（把 /playwm/ 换成 /play/ 即无水印）
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { startMediaJob } from './native-transfer.mjs';
import { COOKIE_FILE as STATE_COOKIE_FILE, TTWID_FILE as STATE_TTWID_FILE } from './paths.mjs';
import { parseNetscapeCookies } from './cookies.mjs';
import { probeStreamMeta } from './media-meta.mjs';
import { findPickedVideo, hasVideoPick, qualityFileTag } from './quality.mjs';

const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const COOKIE_FILE = STATE_COOKIE_FILE;

export const looksLikeDouyin = (url) => /(^|\/\/)([a-z0-9-]+\.)?(douyin|iesdouyin)\.com\//i.test(String(url));

const TTWID_FILE = STATE_TTWID_FILE;
let ttwidCache = null;

/** 从 cookies.txt 里捞一个现成的 ttwid（有就用，省一次注册） */
function ttwidFromJar() {
  try {
    const hit = parseNetscapeCookies(readFileSync(COOKIE_FILE, 'utf8'))
      .find((r) => r.name === 'ttwid' && /douyin/.test(r.domain));
    return hit ? hit.value : '';
  } catch {
    return '';
  }
}

/**
 * 抖音只需要一个匿名访客标识 ttwid，不需要登录。
 * 本地没有就向字节的 union register 接口领一个，并缓存 7 天。
 */
async function getTtwid() {
  if (ttwidCache) return ttwidCache;

  try {
    const saved = JSON.parse(readFileSync(TTWID_FILE, 'utf8'));
    if (saved?.ttwid && Date.now() - (saved.at || 0) < 7 * 86400_000) {
      ttwidCache = saved.ttwid;
      return ttwidCache;
    }
  } catch { /* 没有缓存 */ }

  const fromJar = ttwidFromJar();
  if (fromJar) {
    ttwidCache = fromJar;
    return ttwidCache;
  }

  try {
    const res = await fetch('https://ttwid.bytedance.com/ttwid/union/register/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA_MOBILE },
      body: JSON.stringify({
        region: 'cn', aid: 1768, needFid: false, service: 'www.ixigua.com',
        migrate_info: { ticket: '', source: 'node' }, cbUrlProtocol: 'https', union: true,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const sc of cookies) {
      const m = /^ttwid=([^;]+)/.exec(sc);
      if (m) {
        ttwidCache = m[1];
        try { writeFileSync(TTWID_FILE, JSON.stringify({ ttwid: m[1], at: Date.now() }), 'utf8'); } catch { /* ignore */ }
        return ttwidCache;
      }
    }
  } catch { /* 签发失败就退回空 cookie */ }

  return '';
}

async function douyinCookieHeader() {
  const ttwid = await getTtwid();
  return ttwid ? `ttwid=${ttwid}` : '';
}

async function follow(url, jar) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(current, {
      headers: { 'User-Agent': UA_MOBILE, Cookie: jar, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    const location = res.headers.get('location');
    if (!location) return current;
    current = new URL(location, current).toString();
  }
  return current;
}

/** 从任意抖音链接里拿到 aweme_id。 */
export async function resolveAwemeId(input) {
  const text = String(input || '').trim();
  const direct = text.match(/(?:video|note|share\/video)\/(\d{15,25})/);
  if (direct) return direct[1];
  const jar = await douyinCookieHeader();
  const finalUrl = await follow(text, jar);
  const m = finalUrl.match(/(?:video|note|share\/video)\/(\d{15,25})/);
  if (!m) throw new Error('没能从链接里解析出视频 ID');
  return m[1];
}

function toNoWatermark(u) {
  return String(u).replace('/playwm/', '/play/');
}

/** 只改播放地址的 ratio 参数（/aweme/v1/play/ 支持 720p / 1080p / default 等）。 */
export function withPlayRatio(url, ratio) {
  const u = String(url || '');
  if (!u) return '';
  if (/([?&])ratio=/i.test(u)) return u.replace(/([?&]ratio=)[^&]*/i, '$1' + ratio);
  return u + (u.includes('?') ? '&' : '?') + 'ratio=' + encodeURIComponent(ratio);
}

export function prettyBytes(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '';
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2).replace(/\.?0+$/, '') + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1).replace(/\.?0+$/, '') + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return v + ' B';
}

/**
 * 用 Range: bytes=0-0 读出 CDN 文件总大小（仅用于「原画」档位提示，不下载正片）。
 * 失败返回 0；不因为大小探测失败而影响 probe 主体。
 */
async function probeRemoteSize(url) {
  if (!url) return 0;
  try {
    const res = await fetch(url, {
      headers: { ...STREAM_HEADERS, Range: 'bytes=0-0' },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    });
    try { await res.body?.cancel(); } catch { /* ignore */ }
    const m = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
    if (m) return Number(m[1]) || 0;
    if (res.status === 200) return Number(res.headers.get('content-length')) || 0;
    return 0;
  } catch {
    return 0;
  }
}

/** 探测：返回与面板通用的 info 结构。 */
export async function douyinProbe(input, opts = {}) {
  const id = await resolveAwemeId(input);
  const jar = await douyinCookieHeader();
  const shareUrl = `https://www.iesdouyin.com/share/video/${id}/`;
  const res = await fetch(shareUrl, {
    headers: { 'User-Agent': UA_MOBILE, Cookie: jar, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`分享页返回 HTTP ${res.status}`);
  const html = await res.text();

  const m = html.match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
  if (!m) throw new Error('分享页里没找到数据（可能改版）');

  let data;
  try { data = JSON.parse(m[1]); }
  catch { throw new Error('分享页数据结构无法解析'); }

  const loader = data.loaderData || {};
  let item = null;
  for (const value of Object.values(loader)) {
    const list = value?.videoInfoRes?.item_list;
    if (Array.isArray(list) && list.length) { item = list[0]; break; }
  }
  if (!item) throw new Error('没有拿到视频信息（可能已删除、私密，或需要登录）');

  const playList = (item.video?.play_addr?.url_list || []).filter((u) => typeof u === 'string' && u);
  const images = (item.images || [])
    .map((img) => (img.url_list || [])[0] || (img.download_url_list || [])[0])
    .filter(Boolean)
    .map((url, i) => ({ id: `img${i + 1}`, label: `图 ${i + 1}`, url }));
  /* 图文笔记的 video.play_addr 是配乐 mp3，不能当视频；有图就当图文处理。 */
  const audioOnlyPlay = playList.length > 0
    && playList.every((u) => /\.mp3(?:[?&#]|$)|music-east|music-west|ies-music/i.test(u));

  /* 图文作品：有图片，或没有视频流（/只有配乐），走图片下载 */
  if (images.length > 0 || !playList.length || audioOnlyPlay) {
    if (!images.length) throw new Error('这个作品既没有视频也没有图片');
    return {
      source: 'douyin', bvid: '', aid: 0, cid: 0,
      title: item.desc || `抖音 ${id}`,
      partTitle: '', page: 1, pageCount: 1,
      duration: 0,
      cover: images[0].url,
      up: { mid: 0, name: item.author?.nickname || '', face: (item.author?.avatar_thumb?.url_list || [])[0] || '' },
      videos: [], audios: [],
      images,
      covers: [],
      awemeId: id,
    };
  }
  const watermarked = playList[0];
  const clean = toNoWatermark(watermarked);
  const origRatioHeight = Number(/ratio=(\d+)p/.exec(watermarked)?.[1]) || 720;
  const srcW = Number(item.video?.width) || 0;
  const srcH = Number(item.video?.height) || 0;
  const shortSide = Math.min(srcW, srcH) || origRatioHeight;
  const srcRes = srcW && srcH ? `${srcW}×${srcH}` : '';

  // 分享页默认只给 ratio=720p 的压缩流。抖音 /aweme/v1/play/ 还支持：
  //   ratio=1080p  → 1080P（短边 1080）高码率转码档
  //   ratio=default → 平台源文件（原画，码率与分辨率最高；可能非常大，例如 4K 源接近 10GB）
  // 参考 jiji262/douyin-downloader 的「highest=1080p / original=default」策略：
  // 原画只作为显式可选项；体积 ≤1GB 时排第一并默认选中，否则 1080P 排第一，原画列在其后。
  const candidates = [];
  if (shortSide >= 1080) {
    const originalUrl = withPlayRatio(clean, 'default');
    const originalSize = await probeRemoteSize(originalUrl);
    const highUrl = withPlayRatio(clean, '1080p');
    const originalLabel = `${shortSide >= 2160 ? '4K' : shortSide >= 1440 ? '2K' : '1080P'} 原画 · ${prettyBytes(originalSize)}`;
    const origQn = shortSide >= 2160 ? 2160 : 1081;
    const original = originalSize > 0 ? {
      id: `dy:orig:${origQn}`,
      qn: origQn,
      group: `dy:orig:${origQn}`,
      groupLabel: originalLabel,
      label: originalLabel,
      width: srcW,
      fps: 0,
      codec: 'H.264',
      height: shortSide,
      size: originalSize,
      vip: false,
      bandwidth: 0,
      url: originalUrl,
      backups: [], // 分享默认流不是高画质档的备用 CDN。
      _size: originalSize,
    } : null;
    const high = {
      id: 'dy:high:1080',
      qn: 1080,
      group: 'dy:high:1080',
      groupLabel: '1080P 高清',
      label: '1080P 高清',
      width: 1920,
      fps: 0,
      codec: 'H.264',
      height: 1080,
      size: 0,
      vip: false,
      bandwidth: 0,
      url: highUrl,
      backups: [], // 分享默认流不是高画质档的备用 CDN。
    };
    if (original && original._size <= 1_000_000_000) candidates.push(original);
    candidates.push(high);
    if (original && original._size > 1_000_000_000) candidates.push(original);
  }
  /* 正常分享页是 ratio=720p；如果哪天默认流变成 1080p/4K，也不能和 1080P/原画撞 id/qn/group。 */
  const usedQn = new Set(candidates.map((c) => String(c.qn)));
  const shareQn = usedQn.has(String(origRatioHeight)) ? `share:${origRatioHeight}` : origRatioHeight;
  candidates.push({
    id: `dy:share:${origRatioHeight}`,
    qn: shareQn,
    group: `dy:share:${origRatioHeight}`,
    groupLabel: `${origRatioHeight}P 无水印`,
    label: `${origRatioHeight}P 无水印`,
    fps: 0,
    codec: 'H.264',
    height: origRatioHeight,
    size: 0,
    vip: false,
    bandwidth: 0,
    url: clean,
    backups: [], // 不把其他版本静默当作所选版本。
  });
  const videos = candidates.map(({ _size, ...v }) => v);
  /* 分享页没有 fps 字段；本机有 ffprobe 时并发读每个候选的流头补真实帧率（失败保持 0=未知）。 */
  if (opts?.ffprobe) {
    const metas = await Promise.all(videos.map((v) => v.url ? probeStreamMeta(opts.ffprobe, v.url, STREAM_HEADERS).catch(() => null) : null));
    for (let i = 0; i < videos.length; i++) {
      if (metas[i] && metas[i].fps > 0) videos[i].fps = metas[i].fps;
    }
  }

  return {
    source: 'douyin',
    bvid: '', aid: 0, cid: 0,
    title: item.desc || `抖音 ${id}`,
    partTitle: '',
    page: 1, pageCount: 1,
    duration: Math.round((item.video?.duration || 0) / 1000) || 0,
    cover: item.video?.origin_cover?.url_list?.[0] || item.video?.cover?.url_list?.[0] || '',
    /* 抖音同时可能给 3:4 / 4:3 / 动态封面，逐份列出来 */
    covers: [
      { id: 'origin', label: '原图', url: item.video?.origin_cover?.url_list?.[0] },
      { id: 'cover', label: '封面', url: item.video?.cover?.url_list?.[0] },
      { id: 'dynamic', label: '动态封面', url: item.video?.dynamic_cover?.url_list?.[0] },
    ].filter((c, i, arr) => c.url && arr.findIndex((x) => x.url === c.url) === i),
    up: { mid: 0, name: item.author?.nickname || '', face: (item.author?.avatar_thumb?.url_list || [])[0] || '' },
    videos,
    audios: [],
    images,
    awemeId: id,
    srcRes,
  };
}

/* ── 下载 ────────────────────────────────────────────────────────────── */

const STREAM_HEADERS = { 'User-Agent': UA_MOBILE, Referer: 'https://www.douyin.com/' };

export async function startDouyinDownload(req, { info, onUpdate } = {}) {
  const pick = req.pick || {};
  const wantsVideo = hasVideoPick(pick) && Boolean(info.videos?.length);
  const v = wantsVideo ? findPickedVideo(info.videos, pick) : undefined;
  return startMediaJob(req, info, onUpdate, {
    id: info.awemeId, headers: STREAM_HEADERS,
    video: hasVideoPick(pick) ? v || null : undefined,
    quality: v && info.videos?.length > 1 ? qualityFileTag(v) : '',
  });
}

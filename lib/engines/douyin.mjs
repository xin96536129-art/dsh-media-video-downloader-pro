/**
 * 抖音原生解析：短视频走分享页 SSR（iesdouyin.com），不依赖 yt-dlp 的 msToken。
 *
 * 链路：v.douyin.com 短链 → 跟跳拿 aweme_id → 分享页 HTML
 *      → window._ROUTER_DATA → videoInfoRes.item_list[0]
 *      → video.play_addr（把 /playwm/ 换成 /play/ 即无水印）
 */
import { startMediaJob } from './native-transfer.mjs';
import { cookieMatchesUrl } from './cookies.mjs';
import { probeStreamMeta } from './media-meta.mjs';

const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

export const looksLikeDouyin = (url) => /(^|\/\/)([a-z0-9-]+\.)?(douyin|iesdouyin)\.com\//i.test(String(url));

const PAGE_HOST = /^(?:(?:www|v|m)\.)?(?:douyin|iesdouyin)\.com$/i;
let visitor = { rows: [], controller: new AbortController() };

export function setVisitorCookies(rows = [], source = '', imported = false) {
  if (source && source === visitor.source) return;
  const previous = visitor;
  visitor = {
    controller: new AbortController(), source, imported,
    rows: rows.filter(c => c.name === 'ttwid' && c.value && PAGE_HOST.test(c.domain))
      .sort((a, b) => b.path.length - a.path.length),
  };
  previous.controller.abort(new Error('登录状态已变更，请重新解析'));
}

function issuedVisitor(header) {
  const match = /^ttwid=([^;\s\x00-\x1f\x7f]+)(?=;|$)/.exec(header);
  if (!match) return null;
  const now = Date.now();
  const age = /;\s*max-age=([^;]*)/i.exec(header)?.[1];
  const expires = /;\s*expires=([^;]*)/i.exec(header)?.[1];
  if (age !== undefined && !/^\d+$/.test(age)) return null;
  const limit = now + 7 * 86400_000;
  const until = Math.min(limit, age !== undefined ? now + Number(age) * 1000 : expires !== undefined ? Date.parse(expires) : limit);
  return until > now ? { value: match[1], until } : null;
}

// Anonymous registration has no access to the imported jar and never persists to disk.
async function registerVisitor(signal) {
  try {
    const res = await fetch('https://ttwid.bytedance.com/ttwid/union/register/', {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA_MOBILE },
      body: JSON.stringify({
        region: 'cn', aid: 1768, needFid: false, service: 'www.ixigua.com',
        migrate_info: { ticket: '', source: 'node' }, cbUrlProtocol: 'https', union: true,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    await res.body?.cancel();
    if (res.ok) return res.headers.getSetCookie().map(issuedVisitor).find(Boolean);
  } catch { /* Registration failure is not fatal for a public share. */ }
  return null;
}

async function page(url, session, redirect) {
  if (!PAGE_HOST.test(url.hostname) || url.protocol !== 'https:' || url.port || url.username || url.password) {
    throw new Error('抖音分享地址或跳转地址无效');
  }
  const { signal } = session.controller;
  signal.throwIfAborted();
  if (!session.imported && !(session.cached?.until > Date.now())) {
    session.pending ??= registerVisitor(signal).then(issued => {
      signal.throwIfAborted();
      session.cached = issued;
    }).finally(() => { session.pending = null; });
    await session.pending;
    signal.throwIfAborted();
  }
  const value = session.imported ? session.rows.find(c => cookieMatchesUrl(c, url))?.value
    : session.cached?.until > Date.now() ? session.cached.value : '';
  const headers = { 'User-Agent': UA_MOBILE, 'Accept-Language': 'zh-CN,zh;q=0.9' };
  if (value) headers.Cookie = `ttwid=${value}`;
  const res = await fetch(url.href, {
    headers, redirect, signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  });
  signal.throwIfAborted();
  return res;
}

async function follow(url, session) {
  let current = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
  if (current.protocol === 'http:') current.protocol = 'https:';
  for (let hop = 0; hop < 4; hop++) {
    const res = await page(current, session, 'manual');
    const location = res.headers.get('location');
    await res.body?.cancel();
    if (!location || res.status < 300 || res.status >= 400) return current.href;
    current = new URL(location, current);
  }
  throw new Error('抖音分享地址跳转次数过多');
}

/** 从任意抖音链接里拿到 aweme_id。 */
export async function resolveAwemeId(input) {
  const text = String(input || '').trim();
  const direct = text.match(/(?:video|note|share\/video)\/(\d{15,25})/);
  if (direct) return direct[1];
  const finalUrl = await follow(text, visitor);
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
  const session = visitor;
  const id = await resolveAwemeId(input);
  const shareUrl = new URL(`https://www.iesdouyin.com/share/video/${id}/`);
  const res = await page(shareUrl, session, 'error');
  if (!res.ok) throw new Error(`分享页返回 HTTP ${res.status}`);
  const html = await res.text();
  session.controller.signal.throwIfAborted();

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
    session.controller.signal.throwIfAborted();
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
    session.controller.signal.throwIfAborted();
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
  return startMediaJob('douyin', req, info, onUpdate, STREAM_HEADERS);
}

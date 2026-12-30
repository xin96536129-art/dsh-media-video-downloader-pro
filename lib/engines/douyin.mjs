/**
 * 抖音原生解析：短视频走分享页 SSR（iesdouyin.com），不依赖 yt-dlp 的 msToken。
 *
 * 链路：v.douyin.com 短链 → 跟跳拿 aweme_id → 分享页 HTML
 *      → window._ROUTER_DATA → videoInfoRes.item_list[0]
 *      → video.play_addr（把 /playwm/ 换成 /play/ 即无水印）
 */
import { startMediaJob } from './native-transfer.mjs';
import { cookieMatchesUrl } from './cookies.mjs';
import { captureMeasurement } from './media-meta.mjs';
import { checkNativeAccess, requireResource } from './quality.mjs';
import { bindDouyinOriginal, douyinFloor, isDouyinPlay, originalSpec, pinDouyinVideo } from '../sources/douyin-pin.mjs';
import { bindDetails, listedImages, reject } from '../sources/manifest.mjs';
import { pageIssue, pinIssue, sourceIssue, sourceRequest, sourceText } from '../sources/request.mjs';

export { isDouyinPlay };

export const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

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
export async function registerVisitor(signal, fetchImpl = globalThis.fetch) {
  try {
    const res = await fetchImpl('https://ttwid.bytedance.com/ttwid/union/register/', {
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

async function page(url, session, redirect, caller) {
  if (!PAGE_HOST.test(url.hostname) || url.protocol !== 'https:' || url.port || url.username || url.password) {
    throw Object.assign(new Error('抖音分享地址或跳转地址无效'), { code: 'SOURCE_MISMATCH' });
  }
  const signal = caller ? AbortSignal.any([session.controller.signal, caller]) : session.controller.signal;
  signal.throwIfAborted();
  if (!session.imported && !(session.cached?.until > Date.now())) {
    session.pending ??= registerVisitor(session.controller.signal).then(issued => {
      session.controller.signal.throwIfAborted();
      session.cached = issued;
    }).finally(() => { session.pending = null; });
    await session.pending;
    signal.throwIfAborted();
  }
  const value = session.imported ? session.rows.find(c => cookieMatchesUrl(c, url))?.value
    : session.cached?.until > Date.now() ? session.cached.value : '';
  const headers = { 'User-Agent': UA_MOBILE, 'Accept-Language': 'zh-CN,zh;q=0.9' };
  if (value) headers.Cookie = `ttwid=${value}`;
  return sourceRequest(redirect === 'manual' ? 'short' : 'detail', url.href, {
    headers, redirect, signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  });
}

async function follow(url, session, signal) {
  let current = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
  if (current.protocol === 'http:') current.protocol = 'https:';
  for (let hop = 0; hop < 4; hop++) {
    const res = await page(current, session, 'manual', signal);
    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (!location || res.status < 300 || res.status >= 400) return current.href;
    try { current = new URL(location, current); } catch { throw sourceIssue('short', 'redirect'); }
  }
  throw sourceIssue('short', 'redirect');
}

/** 从任意抖音链接里拿到 aweme_id。 */
export async function resolveAwemeId(input, signal) {
  const text = String(input || '').trim();
  const direct = text.match(/(?:video|note|share\/video)\/(\d{15,25})/);
  if (direct) return direct[1];
  const finalUrl = await follow(text, visitor, signal);
  const m = finalUrl.match(/(?:video|note|share\/video)\/(\d{15,25})/);
  if (!m) throw sourceIssue('short', 'redirect');
  return m[1];
}

/** 只改播放地址的 ratio 参数（/aweme/v1/play/ 支持 720p / 1080p / default 等）。 */
export function withPlayRatio(url, ratio) {
  const u = String(url || '');
  if (!u) return '';
  // Preserve every other parameter byte for signed URLs, including nested
  // URLs. Do not append a second ratio to an encoded or ambiguous key.
  const split = u.indexOf('?'), arg = 'ratio=' + encodeURIComponent(ratio);
  if (u.includes('#')) reject('SOURCE_MISMATCH');
  if (split < 0) return u + '?' + arg;
  const parts = u.slice(split + 1).split('&');
  const indexes = [];
  for (const [i, part] of parts.entries()) {
    if (new URLSearchParams(part).keys().next().value?.toLowerCase() === 'ratio') indexes.push(i);
  }
  if (indexes.length > 1) reject('SOURCE_MISMATCH');
  if (indexes.length) parts[indexes[0]] = arg;
  else parts.push(arg);
  return u.slice(0, split + 1) + parts.join('&');
}

export function prettyBytes(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '';
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2).replace(/\.?0+$/, '') + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1).replace(/\.?0+$/, '') + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return v + ' B';
}

/** 探测：返回与面板通用的 info 结构。 */
export async function douyinProbe(input, opts = {}) {
  const session = visitor;
  const signal = AbortSignal.any([session.controller.signal, opts.signal].filter(Boolean));
  const id = await resolveAwemeId(input, signal);
  const shareUrl = new URL(`https://www.iesdouyin.com/share/video/${id}/`);
  const res = await page(shareUrl, session, 'error', signal);
  const html = await sourceText(res);
  signal.throwIfAborted();
  const item = parseDouyinShare(html, id, false, res.status);
  return douyinCandidates(item, id, { ...opts, signal });
}

// Parse exactly one SSR state, never a recommendation or the first of several
// items. Missing IDs are tolerated only by legacy, single-item downloads.
export function parseDouyinShare(html, id, strict = false, status) {
  const marker = /window\._ROUTER_DATA\s*=\s*/g;
  if (!marker.exec(html)) throw sourceIssue('detail', 'invalid');
  const start = marker.lastIndex, end = html.indexOf('</script>', start);
  if (end < 0) throw pageIssue('truncated', status);
  if (marker.exec(html)) throw pageIssue('duplicate', status);

  let data;
  try { data = JSON.parse(html.slice(start, end).trim().replace(/;$/, '')); }
  catch { throw pageIssue('invalid', status); }

  const loader = data?.loaderData || {}, entries = [];
  for (const value of Object.values(loader)) {
    const info = value?.videoInfoRes;
    if (!info) continue;
    try { checkNativeAccess('douyin', info); }
    catch (err) {
      if (err.code === 'SOURCE_RESTRICTED') throw sourceIssue('detail', 'restricted');
      throw err;
    }
    if (info.status_code != null && ![0, '0'].includes(info.status_code)) throw sourceIssue('detail', 'invalid');
    if (!Array.isArray(info.item_list)) continue;
    for (const item of info.item_list) if (item) entries.push(item);
  }
  if (!entries.length) throw sourceIssue('detail', 'invalid');
  if (!strict && entries.length === 1 && entries[0].aweme_id == null) return entries[0];
  const matches = entries.filter(p => p.aweme_id === id);
  if (matches.length !== 1) reject('SOURCE_MISMATCH');
  return matches[0];
}

export async function douyinCandidates(item, id, opts = {}) {
  const denied = checkNativeAccess('douyin', item);
  const artwork = row => {
    const url = row?.url_list?.[0];
    return typeof url === 'string' && !denied(url) ? url : '';
  };
  const up = { mid: 0, name: item.author?.nickname || '', face: artwork(item.author?.avatar_thumb) };
  const urls = item.video?.play_addr?.url_list;
  if (urls != null && !Array.isArray(urls)) reject('MISSING_REQUIRED');
  const playList = (urls ?? []).filter((u) => typeof u === 'string' && u);
  const images = listedImages('douyin', item)
    .map((img, i) => ({ id: `img${i + 1}`, label: `图 ${i + 1}`,
      url: img?.origin_url_list?.[0] || img?.url_list?.[0] || img?.download_url_list?.[0] }));
  if (images.some(img => !img.url)) reject('MISSING_REQUIRED');
  /* 图文笔记的 video.play_addr 是配乐 mp3，不能当视频；有图就当图文处理。 */
  const audioOnlyPlay = playList.length > 0
    && playList.every((u) => /\.mp3(?:[?&#]|$)|music-east|music-west|ies-music/i.test(u));

  /* 图文作品：有图片，或没有视频流（/只有配乐），走图片下载 */
  if (images.length > 0 || !playList.length || audioOnlyPlay) {
    if (!images.length) throw new Error('这个作品既没有视频也没有图片');
    return bindDetails({
      source: 'douyin', bvid: '', aid: 0, cid: 0,
      title: item.desc || `抖音 ${id}`, desc: item.desc,
      partTitle: '', page: 1, pageCount: 1,
      duration: 0,
      cover: images[0].url,
      up,
      videos: [], audios: [],
      images,
      covers: [],
      awemeId: id,
    }, item);
  }
  const watermarked = playList[0];
  const play = isDouyinPlay(watermarked);
  const clean = play ? watermarked.replace(/^([^?#]*\/aweme\/v1\/)playwm(?=\/?(?:\?|#|$))/, '$1play') : watermarked;
  requireResource(denied, clean);
  // Bind a declaration only to the listed file. Changing ratio or removing a
  // watermark can change both the bytes and their length. Never rewrite a CDN
  // file URL into speculative /play variants, including on a 1080p+ work.
  const number = n => typeof n === 'string' && /^\d+$/.test(n) ? Number(n) : n;
  let declared = number(item.video.play_addr.data_size);
  const listedSize = url => url === watermarked && Number.isSafeInteger(declared) && declared > 0 ? declared : 0;
  if (!URL.canParse(watermarked)) reject('SOURCE_MISMATCH');
  const params = new URL(watermarked).searchParams;
  if (params.getAll('ratio').length > 1 || params.getAll('video_id').length > 1 ||
      item.video.vid && params.has('video_id') && params.get('video_id') !== item.video.vid) reject('SOURCE_MISMATCH');
  const ratio = params.get('ratio');
  if ([...params.keys()].some(key => /^(ratio|video_id)$/i.test(key) && key !== key.toLowerCase())) reject('SOURCE_MISMATCH');
  const origRatioHeight = Number(/^(\d{1,5})p$/.exec(ratio)?.[1]) || 0;
  if (item.video.bit_rate != null && !Array.isArray(item.video.bit_rate)) reject('QUALITY_UNVERIFIED');
  if (item.video.bit_rate?.length > 256) reject('SOURCE_LIMIT');
  const dims = { width:number(item.video.width), height:number(item.video.height) };
  if (!play) {
    // A repeated manifest row is not a different rendition. Compare only
    // declarations for this exact file, never import a different tier's size.
    for (const row of item.video.bit_rate ?? []) {
      const src = row?.play_addr;
      if (!Array.isArray(src?.url_list) || !src.url_list.includes(clean)) reject('QUALITY_UNVERIFIED');
      for (const key of ['width','height','data_size']) {
        const n = number(src[key]);
        if (n == null || n === 0) continue;
        if (!Number.isSafeInteger(n) || n < 0) reject('QUALITY_UNVERIFIED');
        const previous = key === 'data_size' ? listedSize(clean) : dims[key];
        if (previous && previous !== n) reject('SOURCE_MISMATCH');
        if (key === 'data_size') declared = n;
        else dims[key] = n;
      }
    }
  }
  const srcW = Number(dims.width) || 0;
  const srcH = Number(dims.height) || 0;
  const shortSide = Math.min(srcW, srcH) || origRatioHeight;
  const srcRes = srcW && srcH ? `${srcW}×${srcH}` : '';

  // 分享页默认只给 ratio=720p 的压缩流。抖音 /aweme/v1/play/ 还支持：
  //   ratio=1080p  → 1080P（短边 1080）高码率转码档
  //   ratio=default → 平台源文件（原画，码率与分辨率最高；可能非常大，例如 4K 源接近 10GB）
  // 参考 jiji262/douyin-downloader 的「highest=1080p / original=default」策略：
  // 原画只作为显式可选项；体积 ≤1GB 时排第一并默认选中，否则 1080P 排第一，原画列在其后。
  const candidates = [];
  let prepared;
  const prepare = async (value, spec) => {
    if (opts.pinOriginal) return opts.pinOriginal(value, spec);
    prepared = await pinDouyinVideo({ headers: STREAM_HEADERS, denied, fetchImpl: opts.fetchImpl }, value, spec, opts.signal);
    return prepared.bytes;
  };
  if (play) {
    const originalUrl = withPlayRatio(clean, 'default');
    const highUrl = withPlayRatio(clean, '1080p');
    requireResource(denied, originalUrl);
    requireResource(denied, highUrl);
    const spec = originalSpec(item.video, originalUrl, highUrl, listedSize(originalUrl));
    const originalSize = await prepare(originalUrl, spec);
    opts.signal?.throwIfAborted();
    if (listedSize(originalUrl) && declared !== originalSize) {
      throw pinIssue('declared');
    }
    const originalLabel = `${shortSide >= 2160 ? '4K' : shortSide >= 1440 ? '2K' : shortSide ? shortSide + 'P' : '尺寸待核'} 原画 · ${prettyBytes(originalSize)}`;
    const origQn = shortSide >= 2160 ? 2160 : 1081;
    const original = originalSize > 0 ? {
      id: `dy:orig:${origQn}`,
      qn: origQn,
      group: `dy:orig:${origQn}`,
      groupLabel: originalLabel,
      label: originalLabel,
      width: srcW,
      pixelHeight: srcH,
      fps: 0,
      codec: '',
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
      codec: '',
      height: 1080,
      size: listedSize(highUrl),
      vip: false,
      bandwidth: 0,
      url: highUrl,
      backups: [], // 分享默认流不是高画质档的备用 CDN。
    };
    if (original && original._size <= 1_000_000_000) candidates.push(original);
    if (shortSide >= 1080) candidates.push(high);
    if (original && original._size > 1_000_000_000) candidates.push(original);
  }
  /* 正常分享页是 ratio=720p；如果哪天默认流变成 1080p/4K，也不能和 1080P/原画撞 id/qn/group。 */
  const usedQn = new Set(candidates.map((c) => String(c.qn)));
  const shareQn = usedQn.has(String(origRatioHeight)) ? `share:${origRatioHeight}` : origRatioHeight;
  if (!play) candidates.push({
    id: 'dy:file', qn: shortSide, group: 'dy:file', groupLabel: srcRes || '清单文件', label: srcRes || '清单文件',
    width: srcW, pixelHeight: srcH, height: Math.min(srcW, srcH), fps: 0, codec: '',
    size: await prepare(clean, {
      expectedBytes: listedSize(clean), videoId: params.get('video_id') || item.video.vid, ratio,
    }),
    vip: false, bandwidth: 0, url: clean, backups: [],
  });
  // A share link already pointing at the original is not an extra 720p
  // choice. An unspecified ratio cannot satisfy a resolution cap either.
  else if (ratio !== 'default' && !candidates.some(v => v.url === clean)) candidates.push({
    id: `dy:share:${origRatioHeight}`,
    qn: shareQn,
    group: `dy:share:${origRatioHeight}`,
    groupLabel: origRatioHeight ? `${origRatioHeight}P 无水印` : '分享档（尺寸待核）',
    label: origRatioHeight ? `${origRatioHeight}P 无水印` : '分享档（尺寸待核）',
    fps: 0,
    codec: '',
    height: origRatioHeight,
    size: listedSize(clean),
    vip: false,
    bandwidth: 0,
    url: clean,
    backups: [], // 不把其他版本静默当作所选版本。
  });
  const videos = candidates.map(({ _size, ...v }) => v);
  if (prepared) bindDouyinOriginal(videos, prepared);
  if (opts.ffprobe) {
    const original = videos.find(v => v.id === 'dy:file' || v.id.startsWith('dy:orig:'));
    const exact = !play && srcW > 0 && srcH > 0 ? { width:srcW, height:srcH } : {};
    if (original) Object.assign(original, captureMeasurement(opts.ffprobe, exact, undefined, douyinFloor(item.video)));
  }
  // Never make speculative remote ffprobe requests for the entire picker.
  // Only a declared field on the exact listed file is known before download.
  const listed = videos.find(v => v.url === watermarked);
  const fps = item.video.play_addr.fps ?? item.video.fps;
  if (listed && Number.isFinite(fps) && fps > 0 && fps <= 1000) listed.fps = fps;

  return bindDetails({
    source: 'douyin',
    bvid: '', aid: 0, cid: 0,
    title: item.desc || `抖音 ${id}`, desc: item.desc,
    partTitle: '',
    page: 1, pageCount: 1,
    duration: Math.round((item.video?.duration || 0) / 1000) || 0,
    cover: artwork(item.video?.origin_cover) || artwork(item.video?.cover),
    /* 抖音同时可能给 3:4 / 4:3 / 动态封面，逐份列出来 */
    covers: [
      { id: 'origin', label: '原图', url: artwork(item.video?.origin_cover) },
      { id: 'cover', label: '封面', url: artwork(item.video?.cover) },
      { id: 'dynamic', label: '动态封面', url: artwork(item.video?.dynamic_cover) },
    ].filter((c, i, arr) => c.url && arr.findIndex((x) => x.url === c.url) === i),
    up,
    videos,
    audios: [],
    images,
    awemeId: id,
    srcRes,
  }, item);
}

/* ── 下载 ────────────────────────────────────────────────────────────── */

const STREAM_HEADERS = { 'User-Agent': UA_MOBILE, Referer: 'https://www.douyin.com/' };

export async function startDouyinDownload(req, { info, onUpdate } = {}) {
  return startMediaJob('douyin', req, info, onUpdate, STREAM_HEADERS);
}

/**
 * 小红书解析。
 *
 * 主路径：移动端分享页（discovery/item + xsec_token + iPhone UA）
 *   → 200 且自带 window.__INITIAL_STATE__
 *   → noteData.data.noteData 里就是笔记
 *   不需要登录、不需要浏览器、不占设备名额。
 *
 * 兜底：链接里没有 xsec_token 时，开真窗口读桌面版的 noteDetailMap。
 */
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { withBrowserPage } from './browser-session.mjs';
import { extractUrl } from './grabber/http.js';
import { startMediaJob } from './native-transfer.mjs';
import { parseFrameRate, forwardMeasurement, probeStreamMeta } from './media-meta.mjs';
import { variantIdentity, checkNativeAccess, nativeAccessFields, requireResource, restrictedPicture, xhsDenials } from './quality.mjs';
import { bindDetails, bindLengths, listedImages } from '../sources/manifest.mjs';
import { parseXhsDetail } from '../sources/album.mjs';
import { missingEndpoint, requestDetail, sourceIssue, sourceRequest, sourceText } from '../sources/request.mjs';

const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

export const looksLikeXhs = (url) => /(xiaohongshu\.com|xhslink\.(?:com|cn))/i.test(String(url));

function deadlineSignal(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/* ── 链接解析：noteId + xsec_token ─────────────────────────────────── */

export function parseXhsUrl(input) {
  const text = String(input || '').trim();
  const idMatch = text.match(/(?:explore|discovery\/item|item)\/([0-9a-f]{20,30})/i);
  const tokenMatch = text.match(/[?&]xsec_token=([^&#]+)/);
  let token = '';
  try { if (tokenMatch) token = decodeURIComponent(tokenMatch[1]); }
  catch { throw sourceIssue('short', 'redirect'); }
  return { id: idMatch ? idMatch[1] : '', token };
}

export async function resolveNoteId(input, signal) {
  signal?.throwIfAborted();
  const parsed = parseXhsUrl(input);
  if (parsed.id) return parsed;

  let current = String(input).trim();
  for (let hop = 0; hop < 6; hop++) {
    const res = await sourceRequest('short', current, { redirect: 'manual', headers: { 'User-Agent': UA_MOBILE }, signal: deadlineSignal(signal, 12000) });
    const loc = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (!loc || ![301,302,303,307,308].includes(res.status)) break;
    let target;
    try { target = new URL(loc, current); } catch { break; }
    if (target.protocol !== 'https:' || target.port || target.username || target.password ||
        !/^(?:(?:www\.)?xiaohongshu\.com|xhslink\.(?:com|cn))$/i.test(target.hostname)) break;
    current = target.href;
    const next = parseXhsUrl(current);
    if (next.id) return next;
  }
  throw sourceIssue('short', 'redirect');
}

/* ── 移动端分享页：主路径 ──────────────────────────────────────────── */

async function probeMobile({ id, token }, signal) {
  const url = `https://www.xiaohongshu.com/discovery/item/${id}`
    + `?source=webshare&xhsshare=pc_web&xsec_token=${encodeURIComponent(token)}&xsec_source=pc_share`;
  const res = await sourceRequest('detail', url, {
    headers: { 'User-Agent': UA_MOBILE, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: deadlineSignal(signal, 20000),
  });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    throw sourceIssue('detail', 'invalid');
  }
  const html = await sourceText(res);
  const { note, state } = parseXhsDetail(html, id);
  return normalize(note, id, state);
}

/**
 * 按真实结构取视频流：note.video.media.stream.{h264|h265|h266|av1}[].masterUrl
 * 编码优先级 h264 > h265 > av1 > h266（h264 兼容性最好）。
 */
const CODEC_PREF = [['h264', 'H.264'], ['h265', 'H.265'], ['av1', 'AV1'], ['h266', 'H.266']];
const CODEC_RANK = { h264: 0, h265: 1, av1: 2, h266: 3 };

export function extractVideos(note) {
  const denied = checkNativeAccess('xhs', note);
  const stream = note?.video?.media?.stream;
  const rows = [];
  for (const [key, label] of CODEC_PREF) {
    for (const item of stream?.[key] || []) {
      if (!item?.masterUrl) continue;
      const width = Number(item.width) || 0;
      const pixelHeight = Number(item.height) || 0;
      const height = Math.min(width, pixelHeight) || pixelHeight || 0;
      const bandwidth = Number(item.avgBitrate || item.videoBitrate) || 0;
      const id = `xhs:${height}:${key}:${bandwidth}`;
      rows.push({
        id,
        qn: height,
        group: `xhs:${height}`,
        groupLabel: height ? `${height}P` : '视频',
        label: height ? `${height}P` : '视频',
        codec: label,
        codecId: key,
        width,
        pixelHeight,
        height,
        exactRate: item.frameRate || item.fps || item.videoFps,
        fps: parseFrameRate(item.frameRate || item.fps || item.videoFps),
        durationMs: Number(item.duration) || 0,
        vip: false,
        bandwidth,
        size: Number(item.size) || 0,
        url: item.masterUrl,
        backups: Array.isArray(item.backupUrls) ? item.backupUrls.filter(u => typeof u === 'string' && u) : [],
      });
    }
  }
  // Some manifests repeat a master URL under the origin key or a second
  // label. Never drop its length on an alias or borrow it from another URL.
  const sizes = bindLengths(rows);
  const out = variantIdentity(rows);
  /* 原始文件：小红书笔记里通常还有 video.consumer.originVideoKey（XHS-Downloader 也优先取它）。
     作为显式的「原画」档；失败时用户仍可选普通转码档。 */
  const originKey = String(note?.video?.consumer?.originVideoKey || '').trim();
  if (originKey && out.length) {
    const originUrl = /^https?:\/\//i.test(originKey) ? originKey : `https://sns-video-bd.xhscdn.com/${originKey}`;
    requireResource(denied, originUrl);
    out.unshift({
      id: 'xhs:origin',
      qn: 9999,
      group: 'xhs:origin',
      groupLabel: '原画',
      label: '原画',
      codec: '原码',
      codecId: 'origin',
      // 转码档的尺寸不是原画的上限；未测量时仅允许原画显式选择或 highest。
      width: 0,
      height: 0,
      fps: 0,
      vip: false,
      bandwidth: 0,
      size: sizes.get(originUrl) || 0,
      url: originUrl,
      backups: [], // 转码流不是原画的备用 CDN。
    });
  }
  out.sort((a, b) => {
    if (a.id === 'xhs:origin' && b.id !== 'xhs:origin') return -1;
    if (b.id === 'xhs:origin' && a.id !== 'xhs:origin') return 1;
    return (b.width * b.pixelHeight - a.width * a.pixelHeight) || (b.height - a.height) || (b.fps - a.fps)
      || ((CODEC_RANK[a.codecId] ?? 9) - (CODEC_RANK[b.codecId] ?? 9))
      || (b.bandwidth - a.bandwidth) || (b.size - a.size) || a.id.localeCompare(b.id);
  });
  return out;
}

// File IDs alone cannot authorize a different host/template. Prefer the
// explicitly listed original, then one unambiguous full detail, never a preview.
export function pictureUrl(img, denied) {
  if (!img || restrictedPicture(img) || img.isThumbnail || /PRV|PREVIEW|THUMB/i.test(img.imageScene)) return '';
  const rows = Array.isArray(img.infoList) ? img.infoList : [];
  const origin = [img.urlOrigin,img.urlOriginal,img.originUrl,img.originalUrl,
    ...rows.filter(r => /^(?:WB|H5|ND)_ORIGIN$/.test(r?.imageScene)).map(r=>r.url)].filter(Boolean);
  const detail = [img.urlDefault,img.url,
    ...rows.filter(r => /^(?:WB|H5|ND)_(?:DTL|DFT)$/.test(r?.imageScene)).map(r=>r.url)].filter(Boolean);
  const chosen = new Set(origin.length ? origin : detail), [value] = chosen;
  if (chosen.size !== 1 || typeof value !== 'string' || denied(value) || value === img.urlPre ||
      rows.some(r=>r?.url === value && /PRV|PREVIEW|THUMB/i.test(r.imageScene))) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        !/^(?:[a-z0-9-]+\.)+xhscdn\.com$/.test(url.hostname) || /!\w*_prv_/i.test(url.pathname)) return '';
    return url.href;
  } catch { return ''; }
}

export function normalize(note, id, wholeState) {
  if ([note.noteId, note.id].some(value => value != null && value !== id)) {
    throw Object.assign(new Error('小红书笔记 ID 与链接不一致'), { code: 'SOURCE_MISMATCH' });
  }
  // A legacy caller may project a restricted wrapper without doing I/O. It
  // must not yield a usable candidate, save order or observation authority.
  const wrapper = wholeState?.noteData, mobile = wrapper?.data;
  try { checkNativeAccess('xhs', null, wrapper, mobile, wholeState?.note?.noteDetailMap?.[id]); }
  catch (e) {
    if (e.code !== 'SOURCE_RESTRICTED' && !requestDetail(e)) throw e;
    const invalid = e.code === 'SOURCE_RESTRICTED' ? { isRestricted:true } : { error:true };
    return bindDetails({ source:'xhs', noteId:id, videos:[], images:[], audios:[], covers:[] }, invalid);
  }
  const videos = extractVideos(note);
  /* 时长：capa.duration 单位是秒；stream[].duration 单位是毫秒。不能用阈值猜单位。 */
  const capaDur = Number(note?.video?.capa?.duration);
  const streamDur = Number(note?.video?.media?.stream?.h264?.[0]?.duration);
  let duration = 0;
  if (Number.isFinite(capaDur) && capaDur > 0) duration = Math.round(capaDur);
  else if (Number.isFinite(streamDur) && streamDur > 0) duration = Math.round(streamDur / 1000);
  const denied = checkNativeAccess('xhs', note);
  const pictures = videos.length ? (Array.isArray(note.imageList) ? note.imageList : []) : listedImages('xhs', note);
  const images = pictures.map(p => pictureUrl(p, denied));
  if (!videos.length && images.some(url=>!url)) {
    throw Object.assign(new Error('图集原图或详情地址不完整，不能用预览或猜测地址替代'), {code:'QUALITY_UNVERIFIED'});
  }
  const cover = pictureUrl(note.cover,denied) || images[0] || '';

  // The desktop download projection is not the full original detail record.
  // It is not evidence for an observation, even if it has a URL.
  const full = mobile?.noteData === note && (note.noteId ?? note.id) === id &&
    !wrapper.error && !mobile.error && !wrapper.isPreview && !mobile.isPreview && !note.isPreview;
  return bindDetails({
    source: 'xhs',
    bvid: '', aid: 0, cid: 0,
    title: note.title || (note.desc || '').split('\n')[0] || `小红书 ${id}`,
    partTitle: '', page: 1, pageCount: 1,
    duration,
    cover,
    up: {
      mid: 0,
      name: note.user?.nickName || note.user?.nickname || '',
      face: typeof note.user?.avatar === 'string' && !denied(note.user.avatar) ? note.user.avatar : '',
    },
    images: videos.length ? [] : images.map((url, i) => ({
      id: `img${i + 1}`,
      label: images.length > 1 ? `图 ${i + 1}` : '图片',
      url,
    })),
    /* 图文作品的图片已经在 images 里；封面只给视频笔记用，避免重复 */
    covers: videos.length && cover ? [{ id: 'cover', label: '封面', url:cover }] : [],
    videos,
    audios: [],
    noteId: id,
    noteType: note.type,
    desc: note.desc || '',
  }, full ? note : undefined);
}

/* ── 兜底：真窗口读桌面版 ──────────────────────────────────────────── */

async function probeBrowser(targetUrl, id, signal) {
  const exe = BROWSERS.find((p) => existsSync(p));
  if (!exe) throw new Error('需要 Edge 或 Chrome 才能读取小红书');
  const url = extractUrl(targetUrl);
  if (!url) throw new Error('无法读取小红书链接');

  return withBrowserPage({ executable: exe, headless: false, timeoutMs: 25000, signal }, async ({ send }, active) => {
    await send('Runtime.enable');
    const navigation = await send('Page.navigate', { url });
    if (navigation.errorText) throw new Error('小红书页面打开失败');

    const expr = `(() => {
      try {
        const map = window.__INITIAL_STATE__?.note?.noteDetailMap;
        if (!map) return { ready: false };
        const entry = map['${id}'];
        const note = entry?.note || entry;
        const access = o => Object.fromEntries(${JSON.stringify(nativeAccessFields)}.map(k => [k, o?.[k]]));
        const errorOf = error => {
          if (!error) return false;
          const code = error.code ?? error;
          const denied = ['number','string'].includes(typeof code) && ${JSON.stringify(xhsDenials)}.includes(String(code).toLowerCase());
          return denied ? 'denied' : access(error);
        };
        const wrapper = { ...access(entry), error: errorOf(entry?.error) };
        if (!note || !note.noteId) return { ready: false, wrapper };
        return { ready: true, wrapper, note: {
          ...access(note), status:access(note.status), error:errorOf(note.error),
          noteId: note.noteId, type: note.type, title: note.title, desc: note.desc,
          user: { nickName: note.user?.nickname || '', avatar: note.user?.avatar || '' },
          video: note.video, cover: note.cover,
          imageCount:note.imageCount, imagesCount:note.imagesCount, imageNum:note.imageNum,
          hasMoreImages:!!(note.hasMore || note.hasMoreImages || note.imageHasMore || note.imageListHasMore || note.hasNextPage || note.nextCursor),
          imageList: (note.imageList || []).map(i => ({ ...access(i), index:i.index, imageScene:i.imageScene, isThumbnail:i.isThumbnail,
            url:i.url, urlDefault:i.urlDefault, urlPre:i.urlPre, urlOrigin:i.urlOrigin, urlOriginal:i.urlOriginal,
            originUrl:i.originUrl, originalUrl:i.originalUrl, infoList:i.infoList })),
        } };
      } catch (e) { return { ready: false }; }
    })()`;

    let note = null;
    let wallHit = false;
    let deadline = Date.now() + 25000;
    const wallExpr = `(() => /需手机扫码|笔记暂时无法浏览|安全验证|请完成验证/.test(document.body ? document.body.innerText : ''))()`;
    const evaluate = async (expression) => {
      // 跳转或验证期间执行上下文可能被页面替换；断开或取消则立即停止。
      const r = await send('Runtime.evaluate', { expression, returnByValue: true }).catch(() => active.throwIfAborted());
      return r?.result?.value;
    };

    for (let i = 0; Date.now() < deadline; i++) {
      const v = await evaluate(expr);
      checkNativeAccess('xhs', v?.note, v?.wrapper);
      if (v?.ready && v.note) { note = v.note; break; }
      if (!wallHit && i % 2 === 1) {
        if (await evaluate(wallExpr) === true) { wallHit = true; deadline = Date.now() + 150000; }
      }
      await sleep(500, null, { signal: active });
    }
    if (!note && wallHit) throw Object.assign(new Error('小红书验证超时，请重新解析并在弹出的临时窗口里完成验证'), { code:'SOURCE_RESTRICTED' });
    if (!note) throw new Error('页面未返回笔记数据');
    return normalize(note, id, null);
  });
}

/* ── 对外 ──────────────────────────────────────────────────────────── */

export async function xhsProbe(input, opts = {}) {
  const signal = opts?.signal;
  const { id, token } = await resolveNoteId(input, signal);
  let info = null;
  if (token) {
    try {
      info = await probeMobile({ id, token }, signal);
    } catch (err) {
      signal?.throwIfAborted();
      // A missing mobile endpoint may still have the same note on desktop.
      // Do not launch a browser for outages, timeouts or access restrictions.
      if (!missingEndpoint(err)) throw err;
      try { info = await probeBrowser(input, id, signal); }
      catch (cause) {
        signal?.throwIfAborted();
        if (requestDetail(cause) || ['MISSING_REQUIRED', 'QUALITY_UNVERIFIED', 'SOURCE_MISMATCH', 'SOURCE_RESTRICTED'].includes(cause.code)) throw cause;
      }
      if (!info) throw err;
    }
  } else {
    info = await probeBrowser(input, id, signal);
  }
  signal?.throwIfAborted();
  /* 分享页的 stream 项不保证带 fps；有 ffprobe 时并发探测未知流的流头补真实帧率。
     已有 fps 的候选不再重复探测；每条候选独立赋值，单条失败保持未知。 */
  if (opts?.ffprobe && info?.videos?.length) {
    const unknown = info.videos.filter((v) => v?.url && !(Number(v.fps) > 0));
    if (unknown.length) {
      const metas = await Promise.all(unknown.map((v) => probeStreamMeta(opts.ffprobe, v.url, H).catch(() => null)));
      for (let i = 0; i < unknown.length; i++) {
        Object.assign(unknown[i], forwardMeasurement(metas[i]));
        if (metas[i]?.codec) unknown[i].codec = metas[i].codec;
        if (metas[i] && metas[i].fps > 0) unknown[i].fps = metas[i].fps;
        if (unknown[i].id === 'xhs:origin' && metas[i]?.width > 0 && metas[i].height > 0) {
          unknown[i].width = metas[i].width;
          unknown[i].pixelHeight = metas[i].height;
          unknown[i].height = metas[i].height;
        }
      }
    }
  }
  return info;
}

/* ── 下载 ──────────────────────────────────────────────────────────── */

const H = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', Referer: 'https://www.xiaohongshu.com/' };
export async function startXhsDownload(req, { info, onUpdate } = {}) {
  return startMediaJob('xhs', req, info, onUpdate, H);
}

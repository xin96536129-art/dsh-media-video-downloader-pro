/**
 * B 站下载引擎。
 *
 * 一条链路走完：WBI 签名请求 → 取 DASH 流 → 带 Referer 下载 → ffmpeg 合流成 mp4。
 *
 * 对外导出：
 *   probe()         解析链接，返回画质/音轨/封面/作者信息
 *   startDownload() 建下载任务，支持视频、音频、封面、头像
 *   findFfmpeg()    定位可用的 ffmpeg
 */
import { createHash } from 'node:crypto';
import { mkdir, rm, mkdtemp } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { findFfmpeg } from './ffmpeg.mjs';
import { publishFile } from './publish.mjs';
export { findFfmpeg };
import { variantIdentity } from './quality.mjs';
import { UA, biliIssue, biliPart, biliSession, biliEdition, biliManifest, verifyBiliLogin } from '../sources/bili.mjs';
import { requestDetail, sourceIssue, sourceRequest, sourceText } from '../sources/request.mjs';
import { cookieHeader } from './cookies.mjs';
import { startPlannedJob, saveArtwork, fetchArtwork, safeName, downloadStream, imageExtFrom } from './native-transfer.mjs';
export { createJob, publicJob, settleJob, getJob, listJobs, cancelJob } from '../jobs.mjs';
export { imageExtFrom, safeName } from './native-transfer.mjs';

export { UA };
const REFERER = 'https://www.bilibili.com';
const ORIGIN = 'https://www.bilibili.com';

/* ─────────────────────────── 登录 Cookie ─────────────────────────── */
/* 匿名只能拿到 ≤480P 的流；带 SESSDATA 才能解锁 720P/1080P/4K。 */

const API = 'https://api.bilibili.com';
const NAV = `${API}/x/web-interface/nav`;
const cleanCookie = raw => String(raw || '').trim().replace(/^cookie:\s*/i, '');
let auth = { manual: '', rows: [], controller: new AbortController() };

export function setCookie(raw, rows = [], source = '') {
  if (source && source === auth.source) return;
  const manual = cleanCookie(raw);
  const previous = auth;
  auth = {
    manual, source, controller: new AbortController(),
    rows: manual ? [] : rows.filter(c => /^(?:api\.)?bilibili\.com$/i.test(c.domain)),
  };
  wbiCache = null;
  imageAllow.clear();
  previous.controller.abort(new Error('登录状态已变更，请重新解析'));
}

export function navCookie(raw, rows = []) {
  return cleanCookie(raw) || cookieHeader(rows, new URL(NAV));
}

export const hasCookie = () => Boolean(navCookie(auth.manual, auth.rows));

/* ───────────────────────────── 出口代理 ───────────────────────────── */
/* Node 的 fetch 不认 Windows 系统代理，而 YouTube / 各站点缩略图往往需要代理。
   这里只对「非 B 站」地址走代理，B 站直连，免得白烧机场流量。 */

let proxyUrl = '';

export function setProxy(v) { proxyUrl = String(v || '').trim(); }
export const getProxy = () => proxyUrl;

function isBiliHost(url) {
  try { return /(^|\.)(hdslb\.com|bilibili\.com)$/i.test(new URL(url).hostname); }
  catch { return false; }
}

/**
 * 由一张原图生成不同比例的封面选项。
 * B 站 CDN 用 `@<宽>w_<高>h_1c.<格式>` 后缀做等比裁剪，服务端实时生成。
 */
export function buildCovers(pic) {
  if (!pic) return [];
  /* 只提供平台下发的原图。B 站另有一份 4:3 封面（cover43），但只有作者本人
     能从创作中心接口取到，公开链接没有通用途径，因此不再提供按比例裁切。 */
  return [{ id: 'origin', label: '封面', url: String(pic).split('@')[0] }];
}

/** 走 curl 拿字节（显式指定代理出口，绕开 Node fetch 不认系统代理的问题）。 */
function curlBytes(url, proxy, signal) {
  return new Promise((resolve, reject) => {
    // Keep both the proxy login and signed image URL out of process listings.
    if (/[\x00-\x1f\x7f]/.test(proxy + url)) throw new Error('代理或图片地址无效');
    const quote = value => '"' + String(value).replace(/["\\]/g, '\\$&') + '"';
    const child = spawn(process.platform === 'win32' ? 'curl.exe' : 'curl', [
      '-q', '-fsSL', '--globoff', '--proto', '=http,https', '--max-time', '90', '--max-filesize', '33554432',
      '--config', '-', '-o', '-',
    ], { windowsHide: true, signal });
    const chunks = [];
    let size = 0;
    child.stdout.on('data', c => {
      size += c.length;
      if (size > 32 * 1024 * 1024) child.kill();
      else chunks.push(c);
    });
    child.stderr.resume(); // curl diagnostics may echo proxy or URL details.
    child.on('error', () => reject(new Error('curl 启动失败')));
    child.stdin.on('error', () => reject(new Error('curl 代理参数传递失败')));
    child.stdin.end(`proxy = ${quote(proxy)}\nurl = ${quote(url)}\n`);
    child.on('close', (code) => {
      const body = Buffer.concat(chunks);
      if (code !== 0) return reject(new Error(`经代理下载失败(${code})`));
      if (!body.length) return reject(new Error('经代理下载到 0 字节'));
      try { resolve({ type: 'image/' + imageExtFrom(body).slice(1).replace('jpg', 'jpeg'), body }); }
      catch (e) { reject(e); }
    });
  });
}

/** 取任意图片/二进制资源：非 B 站且配了代理时走 curl。 */
export async function fetchBytes(url, signal) {
  if (!/^https?:\/\//i.test(url)) throw new Error('图片地址无效');
  signal?.throwIfAborted();
  if (proxyUrl && !isBiliHost(url)) return curlBytes(url, proxyUrl, signal);
  return fetchArtwork(url, { 'User-Agent': UA, Referer: REFERER }, signal);
}

const publicHeaders = { 'User-Agent': UA, Referer: REFERER };

function apiFetch(url, timeout, session) {
  const endpoint = new URL(url);
  if (endpoint.origin !== API) throw new Error('B 站接口地址无效');
  const cookie = auth.manual || cookieHeader(auth.rows, endpoint);
  if (session && biliSession(cookie) !== session.identity) {
    throw Object.assign(new Error('B 站登录状态不一致，请重新登录'), { code:'SOURCE_RESTRICTED' });
  }
  const headers = { ...publicHeaders, Accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  return sourceRequest('manifest', url, {
    headers, redirect: 'error', signal: AbortSignal.any([auth.controller.signal, session?.signal, AbortSignal.timeout(timeout)].filter(Boolean)),
  });
}

const accountSignal = signal => signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000);

/** 校验登录态：返回 { login, uname, face }。 */
export async function loginStatus(cookie = navCookie(auth.manual, auth.rows), signal) {
  if (!cookie) return { login: false };
  const res = await fetch(NAV, {
    headers: { ...publicHeaders, Cookie: cookie }, redirect: 'error', signal: accountSignal(signal),
  });
  const json = await res.json();
  const d = json?.data || {};
  return { login: Boolean(d.isLogin), uname: d.uname || '', face: d.face || '', vip: Boolean(d.vipStatus) };
}

/* ─────────────────────────── 扫码登录 ─────────────────────────── */
/* 走 passport 的 web 二维码通道：这是官方留给第三方的无验证码登录方式，
   扫码登录是这里唯一能完全自动化的方式；短信登录要过滑块验证，宿主侧做不到。 */

export async function qrGenerate(signal) {
  const res = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
    headers: publicHeaders, redirect: 'error',
    signal: accountSignal(signal),
  });
  const json = await res.json();
  if (json.code !== 0 || !json.data?.qrcode_key) throw new Error(json.message || '二维码生成失败');
  return { url: json.data.url, key: json.data.qrcode_key };
}

const QR_STATE = {
  0: 'ok',
  86101: 'waiting',   // 未扫码
  86090: 'scanned',   // 已扫码，待手机确认
  86038: 'expired',   // 二维码失效
};

/**
 * 轮询扫码结果。成功时把 Set-Cookie 拼成请求头，直接可以拿去用。
 * @returns {{ state: 'ok'|'waiting'|'scanned'|'expired'|'unknown', cookie?: string, message?: string }}
 */
export async function qrPoll(key, signal) {
  const res = await fetch(
    `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}&source=main-fe-site-header`,
    { headers: publicHeaders, redirect: 'error', signal: accountSignal(signal) },
  );
  const json = await res.json();
  const code = json?.data?.code;
  const state = QR_STATE[code] || 'unknown';
  if (state !== 'ok') return { state, message: json?.data?.message || json?.message || '' };

  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  let cookie = setCookies.map((c) => c.split(';')[0]).join('; ');

  /* 有的版本不带 Set-Cookie，只在 data.url 里回这些字段 */
  if (!cookie && json.data.url) {
    const q = new URL(json.data.url).searchParams;
    const pairs = [];
    for (const name of ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid']) {
      if (q.get(name)) pairs.push(`${name}=${q.get(name)}`);
    }
    cookie = pairs.join('; ');
  }
  if (!cookie) return { state: 'unknown', message: '登录成功但没拿到 Cookie' };
  return { state: 'ok', cookie };
}

/* ───────────────────────────── WBI 签名 ───────────────────────────── */

const MIXIN_TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
const md5 = (s) => createHash('md5').update(s).digest('hex');

let wbiCache = null;

async function wbiKeys(session) {
  if (!session && wbiCache?.img && Date.now() - wbiCache.at < 6 * 3600_000) return wbiCache;
  const { signal } = auth.controller;
  const json = await manifestJson(await apiFetch(NAV, 15000, session), true);
  signal.throwIfAborted();
  verifyBiliLogin(json?.data, session?.identity);
  const img = json?.data?.wbi_img;
  if (![img?.img_url, img?.sub_url].every(s => typeof s === 'string' && s)) throw sourceIssue('manifest', 'invalid');
  const pick = (u) => u.split('/').pop().split('.')[0];
  const nav = { isLogin: json.data.isLogin, vipStatus: json.data.vipStatus ?? json.data.vip?.status };
  wbiCache = { at: Date.now(), img: pick(img.img_url), sub: pick(img.sub_url), nav };
  return wbiCache;
}

export async function signQuery(params) {
  const keys = await wbiKeys();
  const raw = keys.img + keys.sub;
  const mixin = MIXIN_TAB.map((i) => raw[i]).join('').slice(0, 32);
  const p = { ...params, wts: Math.floor(Date.now() / 1000) };
  const q = Object.keys(p).sort().map((k) => {
    const v = String(p[k]).replace(/[!'()*]/g, '');
    return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
  }).join('&');
  return `${q}&w_rid=${md5(q + mixin)}`;
}

async function manifestJson(res, nav = false) {
  const raw = await sourceText(res);
  let json;
  try { json = JSON.parse(raw); } catch { throw sourceIssue('manifest', 'invalid'); }
  if (json?.code !== 0 && !(nav && json?.code === -101 && json.data?.isLogin === false)) throw biliIssue(json?.code);
  if (!json.data || typeof json.data !== 'object' || Array.isArray(json.data)) throw sourceIssue('manifest', 'invalid');
  return json;
}

async function apiGet(path, params = {}, { wbi = true, session } = {}) {
  const { signal } = auth.controller;
  const q = wbi
    ? await signQuery(params)
    : new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))).toString();
  signal.throwIfAborted();
  const res = await apiFetch(`${API}${path}?${q}`, 20000, session);
  const json = await manifestJson(res);
  return json.data;
}

/* ───────────────────────────── 输入解析 ───────────────────────────── */

const SHORT = /^(?:https?:\/\/)?(?:b23\.tv|bili2233\.cn)\//i;
const BARE = /^(?:BV[a-z0-9]{10}|av\d+)(?:[?/#]|$)/i;
const mismatch = () => Object.assign(new Error('B 站视频地址或分 P 无效，请核对后重新解析'), { code: 'SOURCE_MISMATCH' });

function shortTarget(url) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password
    || !/^(?:b23\.tv|bili2233\.cn|(?:(?:www|m)\.)?bilibili\.com)$/i.test(url.hostname)) {
    throw mismatch();
  }
}

/**
 * b23.tv / bili2233.cn 短链展开成完整视频地址。
 * 短链只做 302，跟随 Location 即可拿到 BV 号。
 */
export async function expandBiliShort(input, signal) {
  const text = String(input || '').trim();
  if (!SHORT.test(text)) return text;

  const initial = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  if (initial.protocol === 'http:') initial.protocol = 'https:';
  let current = initial, part;
  for (let hop = 0; hop < 5; hop++) {
    shortTarget(current);
    part = biliPart(current.searchParams, part);
    if (!SHORT.test(current.href)) {
      if (part) current.searchParams.set('p', String(part));
      parseTarget(current.href);
      return current.href;
    }
    current.search = '';
    const res = await sourceRequest('short', current.href, {
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)].filter(Boolean)),
    }, { exact: true });
    const loc = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (!loc || ![301,302,303,307,308].includes(res.status)) throw sourceIssue('short', 'redirect');
    try { current = new URL(loc, current); } catch { throw mismatch(); }
  }
  throw mismatch();
}

export function parseTarget(input) {
  const text = String(input || '').trim();
  if (!text) throw new Error('请输入 B 站视频链接或 BV 号');
  let url;
  try { url = new URL(BARE.test(text) ? `${ORIGIN}/video/${text}` : /^https?:\/\//i.test(text) ? text : `https://${text}`); }
  catch { throw mismatch(); }
  if (url.username || url.password || url.port || !/^(?:(?:www|m)\.)?bilibili\.com$/i.test(url.hostname)) throw mismatch();
  const page = biliPart(url.searchParams) ?? 1;
  const id = /^\/video\/([a-zA-Z0-9]+)\/?$/.exec(url.pathname)?.[1];
  if (/^BV[0-9A-Za-z]{10}$/.test(id)) return { bvid: id, page };
  if (/^av[1-9]\d*$/i.test(id) && Number.isSafeInteger(+id.slice(2))) return { aid: +id.slice(2), page };
  throw mismatch();
}

/** True when the text looks like something this plugin can resolve. */
export function looksLikeBilibili(text) {
  return BARE.test(text) || SHORT.test(text) || /^(?:https?:\/\/)?(?:(?:www|m)\.)?bilibili\.com\/video\//i.test(text);
}

/* ─────────────────────── 画质 / 音质映射表 ─────────────────────── */

export const VIDEO_QN = {
  127: '8K 超清', 126: '杜比视界', 125: '真彩 HDR', 120: '4K 超清',
  116: '1080P 60帧', 112: '1080P 高码率', 80: '1080P 高清', 74: '720P 60帧',
  64: '720P 高清', 32: '480P 清晰', 16: '360P 流畅', 6: '240P 极速',
};
const VIP_QN = new Set([127, 126, 125, 120, 116, 112, 74]);

export const AUDIO_ID = {
  30280: { label: '192K', kbps: 192 },
  30250: { label: '杜比全景声', kbps: 448, vip: true },
  30251: { label: 'Hi-Res 无损', kbps: 1400, vip: true },
  30232: { label: '132K', kbps: 132 },
  30216: { label: '64K', kbps: 64 },
};

const CODEC_ID = { AVC: 7, HEVC: 12, AV1: 13 };

/* ─────────────────────── 元数据 + 流清单 ─────────────────────── */

export async function probe(input, caller) {
  const signal = AbortSignal.any([auth.controller.signal, caller].filter(Boolean));
  const short = SHORT.test(String(input).trim());
  let specified = false;
  try {
    const expanded = await expandBiliShort(input, signal);
    const target = parseTarget(expanded);
    specified = new URL(expanded, ORIGIN).searchParams.has('p');
    const info = await probeTarget(target, signal);
    if ((specified || short || info.pageCount > 1) && !info.videos.length) {
      throw Object.assign(new Error('指定分 P 没有可确认的视频流'), { code: 'MISSING_REQUIRED' });
    }
    return info;
  }
  catch (error) {
    signal.throwIfAborted();
    if (requestDetail(error)) throw error;
    if ((short || specified) && !['SOURCE_MISMATCH','SOURCE_RESTRICTED','QUALITY_UNVERIFIED','MISSING_REQUIRED'].includes(error.code)) {
      throw Object.assign(new Error('无法确认指定分 P，已停止解析'), { code:'MISSING_REQUIRED' });
    }
    throw error;
  }
}

async function probeTarget(target, signal) {
  signal.throwIfAborted();
  const session = { identity: biliSession(navCookie(auth.manual, auth.rows)), signal };
  const view = await apiGet('/x/web-interface/view',
    target.bvid ? { bvid: target.bvid } : { aid: target.aid }, { wbi: false, session });
  signal.throwIfAborted();

  const source = biliEdition(view, { id: target, part: target.page }, true);
  const { part: page, bvid, cid } = source;
  const pageInfo = view.pages?.[page - 1];
  // The signing keys may be reused, but not an earlier account entitlement.
  const { nav } = await wbiKeys(session);
  const catalog = await biliManifest(async (name, params) => {
    signal.throwIfAborted();
    return apiGet('/x/player/wbi/' + name, params, { session });
  }, source, nav, true);
  signal.throwIfAborted();

  /* Keep every codec/fps variant of every quality tier.
   * The panel groups variants by `group` (one card per qn) and lets the user
   * pick fps/codec in the advanced section; download uses pick.videoId. */
  const videos = variantIdentity(catalog.videos.sort((a,b) => +(b === catalog.selected) - +(a === catalog.selected)
    || b.pixels - a.pixels || b.fps - a.fps || b.id - a.id || CODEC_ID[a.codec] - CODEC_ID[b.codec] || b.rate - a.rate)
    .map(v => {
      const codecid = CODEC_ID[v.codec], fps = Math.round((v.fps || 0) * 100) / 100;
      const height = Math.min(v.width, v.height), label = VIDEO_QN[v.id] || `${height}P`;
      return { id: `bili:${v.id}:${codecid}:${fps}:${v.rate}`, qn:v.id, group:`bili:${v.id}`,
        groupLabel:label, label, vip:VIP_QN.has(v.id), width:v.width, pixelHeight:v.height, height,
        exactRate:v.fps, codecProfile:v.codecProfile,
        fps, codec:v.codec, codecid, hdr:v.hdr, depth:v.depth, bandwidth:v.rate, size:v.bytes || 0,
        url:v.url, backups:v.backups, merge:true };
    }));
  const audios = catalog.audios.sort((a,b) => +(b === catalog.audio) - +(a === catalog.audio) || b.id - a.id)
    .map(a => {
      const format = AUDIO_ID[a.id], duplicate = catalog.audios.some(t => t !== a && t.id === a.id);
      const id = duplicate ? [a.id, a.codec, a.role, a.lang, a.rate].join(':') : a.id;
      const label = [format?.label || a.codec, a.role !== 'main' && a.role, a.lang].filter(Boolean).join(' · ');
      return { id, label, codec:a.codec, kbps:format?.kbps || Math.round(a.rate / 1000),
        role:a.role, language:a.lang, bandwidth:a.rate, size:a.bytes, depth:a.depth,
        sampling:a.sampling, channels:a.channels, codecProfile:a.codecProfile,
        vip:Boolean(format?.vip), url:a.url, backups:a.backups };
    });
  if (new Set(audios.map(a => a.id)).size !== audios.length) throw mismatch();

  return {
    bvid, aid: view.aid, cid,
    title: view.title,
    partTitle: view.pages?.length > 1 ? (pageInfo?.part || `P${page}`) : '',
    page, pageCount: view.pages?.length || 1,
    duration: pageInfo?.duration ?? view.duration,
    cover: view.pic,
    up: { mid: view.owner?.mid, name: view.owner?.name, face: view.owner?.face },
    videos, audios,
    covers: buildCovers(view.pic),
  };
}

/* ───────────────────────────── 下载原语 ───────────────────────────── */

// 登录 Cookie 仅给固定的 API 主机；媒体走已签名的 CDN 直链。
const streamHeaders = { 'User-Agent': UA, Referer: REFERER, Origin: ORIGIN };

function streamToFile(track, filePath, onProgress, signal, stage) {
  return downloadStream([track.url, ...(track.backups || [])], filePath, streamHeaders, onProgress, signal,
    'manual', undefined, stage, track.bytes);
}

/* 只代理我们自己解析出来的图片地址（B 站 CDN + 各站点缩略图），
   不做开放代理，避免变成 SSRF 跳板。 */
const imageAllow = new Set();

export function registerImage(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
  imageAllow.delete(url);
  imageAllow.add(url);
  if (imageAllow.size > 2048) imageAllow.delete(imageAllow.values().next().value);
}

/** Proxy a video thumbnail through the Host so the page can show it without hotlink blocks. */
export async function fetchImage(url, signal) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('图片地址无效'); }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('图片地址无效');
  const trusted = imageAllow.has(url)
    || /(^|\.)(hdslb\.com|bilibili\.com)$/i.test(parsed.hostname);
  if (!trusted) throw new Error('该图片地址不在允许列表里');

  /* 各平台 CDN 的防盗链只认自己的 Referer：拿 B 站那套去取小红书图片会 403
     （面板里表现就是预览图裂开，但下载本身走的是平台自己的请求头所以正常）。
     这里按域名选 Referer，并且不带 B 站 cookie —— 跨站不该带上登录凭证。 */
  const host = parsed.hostname.toLowerCase();
  const referer = /(^|\.)xhscdn\.com$/.test(host) ? 'https://www.xiaohongshu.com/'
    : /(^|\.)(douyinpic|douyincdn|douyinpic\.com|douyin\.com)$/.test(host) ? 'https://www.douyin.com/'
    : REFERER;

  return fetchArtwork(url, { 'User-Agent': UA, Referer: referer }, signal);
}

/* ───────────────────────────── ffmpeg ───────────────────────────── */

function runFfmpeg(exe, args, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // A truncated track can otherwise be muxed or transcoded with exit code 0.
    const child = spawn(exe, ['-nostdin', '-xerror', ...args], { windowsHide: true, signal });
    let stderr = '';
    child.stderr?.on('data', (d) => { stderr = (stderr + d.toString()).slice(-8000); });
    let failure;
    // AbortError precedes close: wait until ffmpeg releases the staging files on Windows.
    child.on('error', err => { failure = err; });
    child.on('close', code => {
      if (failure) return reject(failure);
      if (code === 0) return resolve();
      reject(new Error(`ffmpeg 失败(${code})：${stderr.split('\n').filter(Boolean).slice(-2).join(' | ')}`));
    });
  });
}

/* ───────────────────────────── 主下载流程 ───────────────────────────── */

/** Consume a resolved DASH plan. Only legacy engine calls supply a raw probe and pick. */
export async function startDownload(req, { info: known, onUpdate } = {}) {
  const info = req.plan ? null : known || await probe(req.url);
  return startPlannedJob('bilibili', req, info, onUpdate, async (context, plan) => {
    const { signal, notify, addItem, track } = context;
    const { video: want, audio, audioFormat, ffmpeg, quality, duration, pageCount } = plan;
    const wantMp3 = audioFormat === 'mp3';
    signal.throwIfAborted();
    await mkdir(req.outDir, { recursive: true });
    const stage = await mkdtemp(join(req.outDir, '.bili-'));
    const jobTmp = suffix => join(stage, suffix);
    try {
      const page = Number.isSafeInteger(Number(plan.page)) ? Number(plan.page) : 1;
      const base = `${safeName(plan.title, 45)}${pageCount > 1 ? ` P${page}` : ''}`;
      const tag = `[${safeName(plan.id, 24)}${pageCount > 1 ? `_P${page}` : ''}]`;

      /* ── 视频 ───────────────────────────────────────────────── */
      async function transferVideo() {
        const qSuffix = quality ? ` [${safeName(quality, 40)}]` : '';
        const item = addItem('video', `视频 ${want.label}${want.fps ? ` ${want.fps}fps` : ''} · ${want.codec}${audio ? ` ＋ 音频 ${audio.label}` : ''}`);
        const tmpV = jobTmp('v.m4s');
        const tmpA = jobTmp('a.m4s');

        const estimate = Math.round((want.bandwidth * duration) / 8);
        const onV = track(item, 'video');
        await streamToFile(want, tmpV, (r, t) => onV(r, t || estimate), signal);

        if (!audio) {
          const target = join(req.outDir, `${base}${tag}${qSuffix}.mp4`);
          item.file = await publishFile(tmpV, target, signal);
          item.status = 'done';
        } else if (!plan.split) {
          const onA = track(item, 'audio');
          const aEstimate = Math.round((audio.kbps * 1000 * duration) / 8);
          await streamToFile(audio, tmpA, (r, t) => onA(r, t || aEstimate), signal, 'audio');
          const ext = audio.codec === 'FLAC' ? 'mkv' : 'mp4';
          const target = join(req.outDir, `${base}${tag}${qSuffix}.${ext}`);
          const tmpMux = jobTmp(`mux.${ext}`);
          item.status = 'muxing'; notify();
          await runFfmpeg(ffmpeg, ['-y', '-loglevel', 'error', '-i', tmpV, '-i', tmpA,
            '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', ...(ext === 'mp4' ? ['-movflags', '+faststart'] : []), tmpMux], signal);
          item.file = await publishFile(tmpMux, target, signal);
          item.status = 'done';
          if (audioFormat) {
            /* 勾了「下载为额外音频文件」：把已经下好的音轨另存一份（勾 MP3 才转码） */
            const extra = addItem('audio', `额外音频 ${audio.label}${wantMp3 ? ' · MP3' : ''}`);
            const aOut = join(req.outDir, `${base}${tag}${qSuffix}.${audioFormat}`);
            if (wantMp3) {
              const tmpMp3 = jobTmp('a.mp3');
              await runFfmpeg(ffmpeg, ['-y', '-loglevel', 'error', '-i', tmpA,
                '-vn', '-c:a', 'libmp3lame', '-q:a', '0', '-f', 'mp3', tmpMp3], signal);
              extra.file = await publishFile(tmpMp3, aOut, signal);
            } else {
              extra.file = await publishFile(tmpA, aOut, signal);
            }
            extra.status = 'done';
          }
        } else {
          /* no ffmpeg: keep both tracks rather than a silent video */
          const vFile = join(req.outDir, `${base}${tag}${qSuffix}.video.mp4`);
          const aFile = join(req.outDir, `${base}${tag}${qSuffix}.audio.m4a`);
          const split = addItem('audio', `音频 ${audio.label} · M4A`);
          const onA = track(split, 'audio');
          await streamToFile(audio, tmpA, onA, signal, 'audio');
          item.file = await publishFile(tmpV, vFile, signal);
          item.status = 'done';
          item.note = '未找到 ffmpeg，视频与音频分开保存';
          split.file = await publishFile(tmpA, aFile, signal);
          split.status = 'done';
        }
        for (const p of item.parts) if (!p.total) p.total = p.received;
        notify();
      }

      try {
        if (want) await transferVideo();
      } finally {
        // A broken video CDN must not discard independent artwork. Cancellation still wins.
        if (!signal.aborted) await saveArtwork(context, plan.artwork, base + tag, fetchBytes);
      }

      /* ── 纯音频 ─────────────────────────────────────────────── */
      if (audioFormat && !want) {
        const item = addItem('audio', `音频 ${audio.label} · ${wantMp3 ? 'MP3' : 'M4A'}`);
        const tmpA = jobTmp('a.m4s');
        const onA = track(item, 'audio');
        const estimate = Math.round((audio.kbps * 1000 * duration) / 8);
        await streamToFile(audio, tmpA, (r, t) => onA(r, t || estimate), signal, 'audio');
        const file = join(req.outDir, `${base}${tag}.${audioFormat}`);
        if (wantMp3) {
          const tmpMp3 = jobTmp('a.mp3');
          item.status = 'muxing'; notify();
          await runFfmpeg(ffmpeg, ['-y', '-loglevel', 'error', '-i', tmpA,
            '-vn', '-c:a', 'libmp3lame', '-q:a', '0', '-f', 'mp3', tmpMp3], signal);
          item.file = await publishFile(tmpMp3, file, signal);
        } else {
          item.file = await publishFile(tmpA, file, signal);
        }
        for (const p of item.parts) if (!p.total) p.total = p.received;
        item.status = 'done'; notify();
      }

    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    }
  }, findFfmpeg);
}

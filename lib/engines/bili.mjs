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
import { mkdir, rename, rm, mkdtemp } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { findFfmpeg } from './ffmpeg.mjs';
export { findFfmpeg };
import { parseFrameRate } from './media-meta.mjs';
import { cookieHeader } from './cookies.mjs';
import { startPlannedJob, saveArtwork, fetchArtwork, safeName, downloadStream, imageExtFrom } from './native-transfer.mjs';
export { createJob, publicJob, settleJob, getJob, listJobs, cancelJob } from '../jobs.mjs';
export { imageExtFrom, safeName } from './native-transfer.mjs';

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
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

function apiFetch(url, timeout) {
  const endpoint = new URL(url);
  if (endpoint.origin !== API) throw new Error('B 站接口地址无效');
  const cookie = auth.manual || cookieHeader(auth.rows, endpoint);
  const headers = { ...publicHeaders, Accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  return fetch(url, {
    headers, redirect: 'error', signal: AbortSignal.any([auth.controller.signal, AbortSignal.timeout(timeout)]),
  });
}

/** 校验登录态：返回 { login, uname, face }。 */
export async function loginStatus(cookie = navCookie(auth.manual, auth.rows)) {
  if (!cookie) return { login: false };
  const res = await fetch(NAV, {
    headers: { ...publicHeaders, Cookie: cookie }, redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  const json = await res.json();
  const d = json?.data || {};
  return { login: Boolean(d.isLogin), uname: d.uname || '', face: d.face || '', vip: Boolean(d.vipStatus) };
}

/* ─────────────────────────── 扫码登录 ─────────────────────────── */
/* 走 passport 的 web 二维码通道：这是官方留给第三方的无验证码登录方式，
   扫码登录是这里唯一能完全自动化的方式；短信登录要过滑块验证，宿主侧做不到。 */

export async function qrGenerate() {
  const res = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
    headers: publicHeaders, redirect: 'error',
    signal: AbortSignal.timeout(15000),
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
export async function qrPoll(key) {
  const res = await fetch(
    `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}&source=main-fe-site-header`,
    { headers: publicHeaders, redirect: 'error', signal: AbortSignal.timeout(15000) },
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

async function wbiKeys() {
  if (wbiCache?.img && Date.now() - wbiCache.at < 6 * 3600_000) return wbiCache;
  const { signal } = auth.controller;
  const res = await apiFetch(NAV, 15000);
  const json = await res.json();
  signal.throwIfAborted();
  const img = json?.data?.wbi_img;
  if (!img?.img_url || !img?.sub_url) throw new Error('无法获取 WBI 密钥（nav 接口异常）');
  const pick = (u) => u.split('/').pop().split('.')[0];
  wbiCache = { at: Date.now(), img: pick(img.img_url), sub: pick(img.sub_url) };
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

async function apiGet(path, params = {}, { wbi = true } = {}) {
  const { signal } = auth.controller;
  const q = wbi
    ? await signQuery(params)
    : new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))).toString();
  signal.throwIfAborted();
  const res = await apiFetch(`${API}${path}?${q}`, 20000);
  if (!res.ok) throw new Error(`B 站接口 HTTP ${res.status}`);
  const json = await res.json();
  if (json.code !== 0) throw new Error(`${json.message || '接口错误'}（code ${json.code}）`);
  return json.data;
}

/* ───────────────────────────── 输入解析 ───────────────────────────── */

const BV_RE = /BV[0-9A-Za-z]{10}/;
const AV_RE = /av(\d{1,20})/i;

function shortTarget(url) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password
    || !/^(?:[a-z0-9-]+\.)*(?:b23\.tv|bili2233\.cn|bilibili\.com)$/i.test(url.hostname)) {
    throw new Error('B 站短链或跳转地址无效');
  }
  return url.href;
}

/**
 * b23.tv / bili2233.cn 短链展开成完整视频地址。
 * 短链只做 302，跟随 Location 即可拿到 BV 号。
 */
export async function expandBiliShort(input) {
  const text = String(input || '').trim();
  if (!/b23\.tv|bili2233\.cn/i.test(text)) return text;

  const initial = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  if (initial.protocol === 'http:') initial.protocol = 'https:';
  let current = shortTarget(initial);
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(current, {
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
    });
    const loc = res.headers.get('location');
    await res.body?.cancel();
    if (!loc || res.status < 300 || res.status >= 400) break;
    current = shortTarget(new URL(loc, current));
    if (/BV[0-9A-Za-z]{10}/i.test(current) || /\/video\/av\d+/i.test(current)) return current;
  }
  /* 兜底：短链页面里也可能带 BV */
  const m = current.match(/BV[0-9A-Za-z]{10}/i);
  if (m) return `https://www.bilibili.com/video/${m[0]}`;
  throw new Error('短链没能展开出视频地址，可能已失效');
}

export function parseTarget(input) {
  const text = String(input || '').trim();
  if (!text) throw new Error('请输入 B 站视频链接或 BV 号');
  const page = Number((text.match(/[?&]p=(\d+)/) || [])[1] || 1) || 1;
  const bv = text.match(BV_RE);
  if (bv) return { bvid: bv[0], page };
  if (/b23\.tv|bili2233\.cn/i.test(text)) throw new Error('短链需要先展开为完整地址（expandBiliShort）');
  const av = text.match(AV_RE);
  if (av) return { aid: Number(av[1]), page };
  throw new Error('没认出 B 站视频地址（支持视频链接 / BV 号 / av 号）');
}

/** True when the text looks like something this plugin can resolve. */
export function looksLikeBilibili(text) {
  return BV_RE.test(text) || AV_RE.test(text) || /bilibili\.com\/video|b23\.tv/.test(text);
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

const CODEC_LABEL = { 7: 'AVC', 12: 'HEVC', 13: 'AV1' };

/* ─────────────────────── 元数据 + 流清单 ─────────────────────── */

export async function probe(input) {
  const { signal } = auth.controller;
  const target = parseTarget(await expandBiliShort(input));
  signal.throwIfAborted();
  const view = await apiGet('/x/web-interface/view',
    target.bvid ? { bvid: target.bvid } : { aid: target.aid }, { wbi: false });
  signal.throwIfAborted();

  const page = Math.min(Math.max(target.page, 1), view.pages?.length || 1);
  const pageInfo = view.pages?.[page - 1];
  const cid = pageInfo?.cid ?? view.cid;
  const bvid = view.bvid;

  const play = await apiGet('/x/player/wbi/playurl', {
    bvid, cid, qn: 127, fnver: 0, fnval: 4048, fourk: 1, platform: 'pc',
  });
  signal.throwIfAborted();

  /* Keep every codec/fps variant of every quality tier.
   * The panel groups variants by `group` (one card per qn) and lets the user
   * pick fps/codec in the advanced section; download uses pick.videoId. */
  const codecPref = (codecid) => (codecid === 7 ? 0 : codecid === 12 ? 1 : 2);
  const seenIds = new Set();
  const videos = (play?.dash?.video || [])
    .filter((v) => v && v.baseUrl && v.id)
    .map((v) => {
      const fps = parseFrameRate(v.frameRate ?? v.frame_rate);
      const bandwidth = Number(v.bandwidth) || 0;
      const width = Number(v.width) || 0;
      const pixelHeight = Number(v.height) || 0;
      const resHeight = Math.min(width, pixelHeight) || pixelHeight || 0;
      return {
        id: `bili:${v.id}:${v.codecid ?? 0}:${fps}:${bandwidth}`,
        qn: v.id,
        group: `bili:${v.id}`,
        groupLabel: VIDEO_QN[v.id] || `${v.height}P`,
        label: VIDEO_QN[v.id] || `${v.height}P`,
        vip: VIP_QN.has(v.id),
        width,
        height: resHeight,
        fps,
        codec: CODEC_LABEL[v.codecid] || `codec${v.codecid}`,
        codecid: v.codecid,
        bandwidth,
        url: v.baseUrl,
        backups: v.backupUrl || [],
        merge: true,
      };
    })
    .filter((v) => {
      if (seenIds.has(v.id)) return false;
      seenIds.add(v.id);
      return true;
    })
    .sort((a, b) => (b.qn - a.qn) || (b.fps - a.fps)
      || (codecPref(a.codecid) - codecPref(b.codecid)) || (b.bandwidth - a.bandwidth));

  const audios = (play?.dash?.audio || []).map((a) => ({
    id: a.id,
    label: AUDIO_ID[a.id]?.label || String(a.id),
    kbps: AUDIO_ID[a.id]?.kbps || Math.round(a.bandwidth / 1000),
    vip: Boolean(AUDIO_ID[a.id]?.vip),
    url: a.baseUrl,
    backups: a.backupUrl || [],
  })).sort((a, b) => b.kbps - a.kbps);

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

function streamToFile(urls, filePath, onProgress, signal) {
  return downloadStream(urls, filePath, streamHeaders, onProgress, signal);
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
export async function fetchImage(url) {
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

  return fetchArtwork(url, { 'User-Agent': UA, Referer: referer });
}

/* ───────────────────────────── ffmpeg ───────────────────────────── */

function runFfmpeg(exe, args, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(exe, ['-nostdin', ...args], { windowsHide: true, signal });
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
    const moveFile = (from, to) => {
      signal.throwIfAborted();
      return rename(from, to);
    };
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
        await streamToFile([want.url, ...(want.backups || [])], tmpV,
          (r, t) => onV(r, t || estimate), signal);

        if (!audio) {
          const target = join(req.outDir, `${base}${tag}${qSuffix}.mp4`);
          await moveFile(tmpV, target);
          item.file = target; item.status = 'done';
        } else if (!plan.split) {
          const onA = track(item, 'audio');
          const aEstimate = Math.round((audio.kbps * 1000 * duration) / 8);
          await streamToFile([audio.url, ...(audio.backups || [])], tmpA,
            (r, t) => onA(r, t || aEstimate), signal);
          const target = join(req.outDir, `${base}${tag}${qSuffix}.mp4`);
          const tmpMux = jobTmp('mux.mp4');
          item.status = 'muxing'; notify();
          await runFfmpeg(ffmpeg, ['-y', '-loglevel', 'error', '-i', tmpV, '-i', tmpA,
            '-c', 'copy', '-movflags', '+faststart', tmpMux], signal);
          await moveFile(tmpMux, target);
          item.file = target; item.status = 'done';
          if (audioFormat) {
            /* 勾了「下载为额外音频文件」：把已经下好的音轨另存一份（勾 MP3 才转码） */
            const extra = addItem('audio', `额外音频 ${audio.label}${wantMp3 ? ' · MP3' : ''}`);
            const aOut = join(req.outDir, `${base}${tag}${qSuffix}.${audioFormat}`);
            if (wantMp3) {
              const tmpMp3 = jobTmp('a.mp3');
              await runFfmpeg(ffmpeg, ['-y', '-loglevel', 'error', '-i', tmpA,
                '-vn', '-c:a', 'libmp3lame', '-q:a', '0', '-f', 'mp3', tmpMp3], signal);
              await moveFile(tmpMp3, aOut);
            } else {
              await moveFile(tmpA, aOut);
            }
            extra.file = aOut; extra.status = 'done';
          }
        } else {
          /* no ffmpeg: keep both tracks rather than a silent video */
          const vFile = join(req.outDir, `${base}${tag}${qSuffix}.video.mp4`);
          const aFile = join(req.outDir, `${base}${tag}${qSuffix}.audio.m4a`);
          const split = addItem('audio', `音频 ${audio.label} · M4A`);
          const onA = track(split, 'audio');
          await streamToFile([audio.url, ...(audio.backups || [])], tmpA, onA, signal);
          await moveFile(tmpV, vFile);
          item.file = vFile; item.status = 'done';
          item.note = '未找到 ffmpeg，视频与音频分开保存';
          await moveFile(tmpA, aFile);
          split.file = aFile; split.status = 'done';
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
        await streamToFile([audio.url, ...(audio.backups || [])], tmpA, (r, t) => onA(r, t || estimate), signal);
        const file = join(req.outDir, `${base}${tag}.${audioFormat}`);
        if (wantMp3) {
          const tmpMp3 = jobTmp('a.mp3');
          item.status = 'muxing'; notify();
          await runFfmpeg(ffmpeg, ['-y', '-loglevel', 'error', '-i', tmpA,
            '-vn', '-c:a', 'libmp3lame', '-q:a', '0', '-f', 'mp3', tmpMp3], signal);
          await moveFile(tmpMp3, file);
        } else {
          await moveFile(tmpA, file);
        }
        for (const p of item.parts) if (!p.total) p.total = p.received;
        item.file = file; item.status = 'done'; notify();
      }

    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    }
  }, findFfmpeg);
}

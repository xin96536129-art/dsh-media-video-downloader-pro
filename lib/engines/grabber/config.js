/**
 * 插件配置。所有可调项都放在 cordis.patch.yml 的 config 里，改完重启即生效。
 * 这里不导出 Config schema（保持零依赖），读取时逐项容错，坏值一律回落到默认值。
 */
export const DEFAULTS = {
  /** 默认输出目录（相对工作区） */
  outputDir: 'downloads',
  /** 指定浏览器可执行文件；留空则自动探测 Chrome / Edge */
  browserPath: '',
  /** 无头浏览器抓取总超时 */
  browserTimeoutMs: 25000,
  /** 命中媒体后额外等待的时间，让签名接口把 JSON 吐完 */
  pageSettleMs: 900,
  /** 单文件体积上限（字节），默认 512 MiB */
  maxBytes: 512 * 1024 * 1024,
  /** 图文作品默认最多保存几张图 */
  maxImages: 30,
  /** 单次普通 HTTP 请求超时 */
  timeoutMs: 20000,
  /** 下载阶段超时 */
  downloadTimeoutMs: 300000,
  /** 请求头 UA：默认桌面 Chrome，抖音/小红书都对它更宽松 */
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
}

function num(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  if (typeof min === 'number' && n < min) return min
  if (typeof max === 'number' && n > max) return max
  return n
}

function str(value, fallback) {
  return typeof value === 'string' ? value : fallback
}

/** 把 loaders 传进来的 config 归一化，永不抛错。 */
export function readConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  return {
    outputDir: str(raw.outputDir, DEFAULTS.outputDir) || DEFAULTS.outputDir,
    browserPath: str(raw.browserPath, DEFAULTS.browserPath),
    browserTimeoutMs: num(raw.browserTimeoutMs, DEFAULTS.browserTimeoutMs, 3000, 180000),
    pageSettleMs: num(raw.pageSettleMs, DEFAULTS.pageSettleMs, 0, 10000),
    maxBytes: num(raw.maxBytes, DEFAULTS.maxBytes, 64 * 1024, 8 * 1024 * 1024 * 1024),
    maxImages: num(raw.maxImages, DEFAULTS.maxImages, 1, 200),
    timeoutMs: num(raw.timeoutMs, DEFAULTS.timeoutMs, 1000, 120000),
    downloadTimeoutMs: num(raw.downloadTimeoutMs, DEFAULTS.downloadTimeoutMs, 5000, 1800000),
    userAgent: str(raw.userAgent, DEFAULTS.userAgent) || DEFAULTS.userAgent,
  }
}
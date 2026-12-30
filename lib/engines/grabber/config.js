// 仅供 HTTP 和浏览器解析。acquire.mjs 的 browserProbe 合并设置，保存统一走 downloads.mjs 的 transferBrowser。
export const DEFAULTS = {
  /** 指定浏览器可执行文件；留空则自动探测 Chrome / Edge */
  browserPath: '',
  /** 无头浏览器抓取总超时 */
  browserTimeoutMs: 25000,
  /** 命中媒体后额外等待的时间，让签名接口把 JSON 吐完 */
  pageSettleMs: 900,
  /** 单次普通 HTTP 请求超时 */
  timeoutMs: 20000,
  /** 请求头 UA：默认桌面 Chrome，抖音/小红书都对它更宽松 */
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
}

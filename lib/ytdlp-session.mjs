import { readFile, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { cookieOptions } from './settings.mjs'
import { parseNetscapeCookies, cookieMatchesHost } from './engines/cookies.mjs'
import { withPrivateDirectory } from './private-inputs.mjs'

// Extractors may use a canonical site after a short link, and paths other than
// the page's. Keep path/secure attributes for the cookie jar to enforce per request.
const canonicalHosts = new Map([
  ['youtu.be', 'www.youtube.com'], ['youtube.com', 'www.youtube.com'], ['m.youtube.com', 'www.youtube.com'],
  ['www.youtube-nocookie.com', 'www.youtube.com'], ['music.youtube.com', 'www.youtube.com'],
  ['b23.tv', 'www.bilibili.com'], ['v.douyin.com', 'www.douyin.com'], ['xhslink.com', 'www.xiaohongshu.com'],
  ['vm.tiktok.com', 'www.tiktok.com'], ['vt.tiktok.com', 'www.tiktok.com'],
])

function scopedJar(text, url) {
  const host = new URL(url).hostname.replace(/\.$/, '')
  const targets = [host, canonicalHosts.get(host)].filter(Boolean)
  const now = Date.now() / 1000
  const lines = []
  for (const c of parseNetscapeCookies(text)) {
    if (!targets.some(h => cookieMatchesHost(c, h, now))) continue
    const domain = c.domain.toLowerCase()
    lines.push([(c.httpOnly ? '#HttpOnly_' : '') + (c.includeSubdomains ? '.' : '') + domain,
      c.includeSubdomains ? 'TRUE' : 'FALSE', c.path, c.secure ? 'TRUE' : 'FALSE', c.expires || 0, c.name, c.value].join('\t'))
  }
  return lines.length ? '# Netscape HTTP Cookie File\n' + lines.join('\n') + '\n' : ''
}

// yt-dlp saves back to cookiefile on exit. Its Python API accepts a writable
// text stream, so neither the original path nor a plaintext copy is needed.
const PYTHON_SESSION = `import io, json, sys, yt_dlp
session = json.load(sys.stdin)
parsed = yt_dlp.parse_options()
if session['cookies']:
    parsed.ydl_opts['cookiefile'] = io.StringIO(session['cookies'])
if session['proxy']:
    parsed.ydl_opts['proxy'] = session['proxy']
with yt_dlp.YoutubeDL(parsed.ydl_opts) as ydl:
    check = session.get('selection')
    if check:
        from yt_dlp.postprocessor.common import PostProcessor
        def agrees(expected, actual, inherited=None):
            for key, value in expected.items():
                seen = actual.get(key)
                if inherited and key in inherited and (check['defaultRow'] or seen is not None):
                    value = inherited[key]
                if seen != value or isinstance(seen, bool) != isinstance(value, bool):
                    return False
            return True
        class WorkPP(PostProcessor):
            def run(self, info):
                if not agrees(check['work'], info) or any(info.get(k) for k in check['restrictions']):
                    sys.exit(73)
                return [], info
        class SelectionPP(PostProcessor):
            def run(self, info):
                tracks = check['tracks']
                selected = info.get('requested_formats') or [info]
                catalog = info.get('formats') or []
                if (not agrees(check['work'], info) or len(tracks) != len(selected)
                        or bool(catalog) != check['listed']
                        or any(not agrees(t, r, check['inherited']) for t, r in zip(tracks, selected))):
                    sys.exit(73)
                for track in (tracks if catalog else []):
                    hits = [f for f in catalog if f.get('format_id') == track['format_id']]
                    if len(hits) != 1 or not agrees(track, hits[0]):
                        sys.exit(73)
                return [], info
        ydl.add_post_processor(WorkPP(), when='after_filter')
        ydl.add_post_processor(SelectionPP(), when='before_dl')
    sys.exit(ydl.download(parsed.urls))`

export function ytdlpInvocation(resolved, extraArgs, { cookies = '', proxy = '', selection } = {}) {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONWARNINGS: 'ignore' }
  if (resolved.vendor) env.PYTHONPATH = resolved.vendor + (process.env.PYTHONPATH ? delimiter + process.env.PYTHONPATH : '')
  if (proxy) {
    for (const key of Object.keys(env)) if (/^(https?|all)_proxy$/i.test(key)) delete env[key]
  }
  const args = ['--ignore-config', ...extraArgs]
  let input
  if (resolved.kind === 'module') {
    env.PYTHONSAFEPATH = '1' // don't let the working directory shadow the shipped module
    if (cookies || proxy || selection) {
      args.unshift('-B', '-c', PYTHON_SESSION)
      input = JSON.stringify({ cookies, proxy, selection })
    } else args.unshift('-B', '-m', 'yt_dlp')
  } else if (proxy) {
    // CLI configs use Python shlex, not shell expansion. Explicit stdin is
    // honored even with --ignore-config; never put a proxy secret in argv.
    args.unshift('--config-locations', '-')
    input = `--proxy '${proxy.replaceAll("'", "'\\''")}'\n`
  }
  return { cmd: resolved.path, args, env, input }
}

export async function withYtdlpSession({ resolved, invoke, base, auth = {}, selection }, url, flags, signal, execute) {
  signal?.throwIfAborted()
  let options, jar
  try {
    options = cookieOptions(auth)
    if (options.source === 'file') {
      const text = auth.cookiesFile ? await readFile(auth.cookiesFile, 'utf8') : auth.cookieText
      jar = scopedJar(text, url)
    }
  } catch { throw new Error('无法读取 Cookie，请检查配置或文件权限') }
  const launch = (cookieArgs, cookies) => {
    signal?.throwIfAborted()
    return execute(invoke(resolved, [...base, ...cookieArgs, ...flags, '--', url], { cookies, proxy: auth.proxy, selection }))
  }
  if (options.source === 'browser') return launch(options.args)
  if (!jar || resolved.kind === 'module') return launch([], jar)
  // Standalone binaries require a writable filename. Lease one only for the
  // lifetime of this child, including an individual segment of an analysis.
  signal?.throwIfAborted()
  return withPrivateDirectory(async dir => {
    signal?.throwIfAborted()
    const file = join(dir, 'session.txt')
    try { await writeFile(file, jar, { flag: 'wx', mode: 0o600 }) }
    catch { throw new Error('无法创建临时 Cookie 文件') }
    return launch(['--cookies', file])
  })
}

// stderr can contain proxy credentials, cookies, signed URLs or local paths.
export function ytdlpErrorHint(line) {
  if (/ffmpeg|ffprobe/i.test(line)) return 'ffmpeg 处理失败，请检查安装与路径'
  if (/requested format|format selection/i.test(line)) return '所选画质不可用，请重新解析'
  if (/sign in|login|cookies/i.test(line)) return '需要登录或更新 Cookie'
  if (/no space left|disk full/i.test(line)) return '磁盘空间不足'
  if (/timed out|timeout/i.test(line)) return '连接超时'
  return line.match(/HTTP Error \d{3}/i)?.[0]
}

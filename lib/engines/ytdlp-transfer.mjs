import { spawn } from 'node:child_process'
import { lstat, mkdtemp, rename, rm } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'

// 与 yt-dlp 的唯一数据协议。普通日志不代表产物，更没有删除文件的权限。
const BYTES = 'VLENS_BYTES '
const FILE = 'VLENS_FILE '
const PROGRESS = `download:${BYTES}[%(info.format_id|0)j,%(progress.downloaded_bytes,progress.total_bytes|0)j,%(progress.total_bytes,progress.total_bytes_estimate|0)j]`

function formatArgs(video, audioOnly) {
  if (audioOnly) return ['-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0']
  const id = String(video?.id ?? '')
  // 与 yt-dlp 对 format_id 的规范化一致；不接受由客户端拼出的选择表达式。
  if (!id || /[\s,/+\[\]()]/.test(id)) throw new Error('无效的 yt-dlp 画质 ID，请重新解析')
  if (video.merge === false) return ['-f', id]
  return ['-f', `${id}+bestaudio[ext=m4a]/${id}+bestaudio`, '--merge-output-format', video.ext === 'webm' ? 'mkv' : 'mp4']
}

// stderr 可能含签名 URL、代理凭据或本地路径，只对外提供确定的错误分类。
function errorHint(line) {
  if (/ffmpeg|ffprobe/i.test(line)) return 'ffmpeg 处理失败，请检查安装与路径'
  if (/requested format|format selection/i.test(line)) return '所选画质不可用，请重新解析'
  if (/sign in|login|cookies/i.test(line)) return '需要登录或更新 Cookie'
  if (/no space left|disk full/i.test(line)) return '磁盘空间不足'
  if (/timed out|timeout/i.test(line)) return '连接超时'
  return line.match(/HTTP Error \d{3}/i)?.[0]
}

function runTransfer({ cmd, args, env }, item, signal, kill) {
  return new Promise((resolveFile, reject) => {
    signal.throwIfAborted()
    const group = process.platform !== 'win32'
    const child = spawn(cmd, args, { windowsHide: true, env, detached: group, stdio: ['ignore', 'pipe', 'pipe'] })
    const abort = () => {
      if (group && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); return } catch { /* 进程已退出 */ }
      }
      kill(child)
    }
    signal.addEventListener('abort', abort, { once: true })
    let file, hint, processError
    const parts = new Map()
    // 两条管道各自解码，跨块字符、CRLF 和末尾无换行均由 readline 处理。
    for (const input of [child.stdout, child.stderr]) {
      const reader = createInterface({ input, crlfDelay: Infinity })
      reader.on('error', () => { processError = '读取 yt-dlp 输出失败'; abort() })
      reader.on('line', line => {
        if (signal.aborted) return
        if (line.startsWith(BYTES)) {
          let data
          try { data = JSON.parse(line.slice(BYTES.length)) } catch { return }
          if (!Array.isArray(data) || typeof data[0] !== 'string' && typeof data[0] !== 'number') return
          const [id, received, total] = data
          if (!Number.isFinite(received) || received < 0 || !Number.isFinite(total) || total < 0) return
          if (!parts.has(id)) {
            if (parts.size) item.parts.push({ name: 'audio' })
            parts.set(id, item.parts.at(-1))
          }
          Object.assign(parts.get(id), { received, total: Math.round(total) })
        } else if (/^VLENS_POST (Merger|ExtractAudio)$/.test(line)) {
          item.status = 'muxing'
        } else if (input === child.stdout && line.startsWith(FILE)) {
          try { file = JSON.parse(line.slice(FILE.length)) } catch { file = null }
        } else if (input === child.stderr && line.startsWith('ERROR:')) {
          hint = errorHint(line) || hint
        }
      })
    }
    // 等 close 而不是 exit：须待 stdout 尾行读取完、写文件的子进程已退出，方可收尾。
    child.once('error', err => { processError = `无法启动 yt-dlp：${err.code || 'spawn'}` })
    child.once('close', (code, reason) => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(new Error('已取消'))
      else if (processError) reject(new Error(processError))
      else if (code !== 0) reject(new Error(`yt-dlp 下载失败 (${code ?? reason})${hint ? '：' + hint : ''}`))
      else resolveFile(file)
    })
  })
}

/** 独占临时目录隔离分片、混流和 MP3 转码。只在完成后用同卷 rename 提交一次。 */
export async function transferYtdlp({ resolved, invoke, base, url, video, audioOnly, multiple, dir, signal, item, kill, ffmpeg }) {
  signal.throwIfAborted()
  const format = formatArgs(video, audioOnly)
  const root = resolve(dir)
  const stage = await mkdtemp(join(root, '.vlens-yt-'))
  try {
    const tag = !audioOnly && multiple ? ' [%(format_id)s]' : ''
    const invocation = invoke(resolved, [
      ...base, '--no-playlist', '--abort-on-error', '--abort-on-unavailable-fragments',
      '--progress', '--progress-delta', '0.25', '--progress-template', PROGRESS,
      '--progress-template', 'postprocess:VLENS_POST %(progress.postprocessor)s',
      '--print', `after_move:${FILE}%(filepath)j`, ...(ffmpeg ? ['--ffmpeg-location', ffmpeg] : []),
      ...format, '-P', stage, '-o', `%(title).120B [%(id)s]${tag}.%(ext)s`, '--', url,
    ])
    const file = await runTransfer(invocation, item, signal, kill)
    if (typeof file !== 'string' || !isAbsolute(file) || relative(stage, dirname(file)) !== '' || /\.(?:part|ytdl)$/i.test(file)) {
      throw new Error('yt-dlp 未报告有效的成品路径')
    }
    if (audioOnly && extname(file).toLowerCase() !== '.mp3') throw new Error('未生成 MP3，请检查 ffmpeg')
    const st = await lstat(file).catch(() => null)
    if (!st?.isFile() || !st.size) throw new Error('yt-dlp 成品不存在或为空')
    const target = join(root, basename(file))
    signal.throwIfAborted()
    await rename(file, target)
    item.file = target
    item.status = 'done'
    if (!item.parts[0].received) Object.assign(item.parts[0], { received: st.size, total: st.size })
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 })
  }
}

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { withYtdlpSession, ytdlpErrorHint } from '../ytdlp-session.mjs'
import { selectionKey, selectionTemplates, validFormatId, verifySelection } from './quality.mjs'
import { checkMeasurement } from './media-meta.mjs'
import { publishFile } from './publish.mjs'

// 与 yt-dlp 的唯一数据协议。普通日志不代表产物，更没有删除文件的权限。
const BYTES = 'VLENS_BYTES '
const FILE = 'VLENS_FILE '
const CHANGED = '无法确认所选作品、画质或音轨仍为同一版本，请重新解析'
const PROGRESS = `download:${BYTES}[%(info.format_id|0)j,%(progress.downloaded_bytes,progress.total_bytes|0)j,%(progress.total_bytes,progress.total_bytes_estimate|0)j]`

function exactSelector(id, kind) {
  // A format ID can itself be yt-dlp syntax (e.g. b, mp4, best.2).
  // Apply an equality filter, never interpolate unvalidated selector text.
  if (!validFormatId(id)) throw new Error('无效的 yt-dlp 画质 ID，请重新解析')
  // yt-dlp's unqualified b may match a silent or audio-only row when
  // incomplete_formats is true. Constrain both components explicitly.
  const required = kind === 'b' ? '[acodec!=none][vcodec!=none]' : ''
  return `${kind}[format_id="${id}"]${required}`
}

export function formatArgs(video, audioOnly, soundTrack) {
  // The extractor runs again on save. Check the work before downloading;
  // yt-dlp splits filter clauses on unescaped '&', even inside quotes.
  const work = (audioOnly ? soundTrack : video)?.work
  const match = work ? ['--match-filters', `id = "${work.replace(/["&]/g, '\\$&')}"`] : []
  if (audioOnly) {
    const audio = soundTrack?.id ? exactSelector(soundTrack.id, soundTrack.embedded ? 'b' : 'ba') : 'bestaudio/best'
    return ['-f', audio, ...match, '-x', '--audio-format', 'mp3', '--audio-quality', '0']
  }
  const value = String(video?.id ?? '')
  if (video?.merge === false) {
    const kind = video.embedded == null ? 'bv*' : video.embedded ? 'b' : 'bv'
    return ['-f', video.synthetic && value === 'best' ? value : exactSelector(value, kind), ...match]
  }
  if (video?.audioId != null) {
    const container = video.ext === 'webm' || video.audioExt && !['mp4','m4a','aac'].includes(video.audioExt) ? 'mkv' : 'mp4'
    return ['-f', `${exactSelector(value, 'bv')}+${exactSelector(video.audioId, 'ba')}`, ...match, '--merge-output-format', container]
  }
  // Compatibility for old callers without a probed companion. Never used to
  // recover from a missing, rejected or expired exact track.
  const id = /^\d{1,200}$/.test(value) ? value : exactSelector(value, 'bv')
  return ['-f', `${id}+bestaudio[ext=m4a]/${id}+bestaudio`, '--merge-output-format', video.ext === 'webm' ? 'mkv' : 'mp4']
}

function runTransfer({ cmd, args, env, input: stdin }, item, signal, kill, selection, prefix) {
  return new Promise((resolveFile, reject) => {
    signal.throwIfAborted()
    const group = process.platform !== 'win32'
    const child = spawn(cmd, args, { windowsHide: true, env, detached: group, stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    if (stdin) child.stdin.on('error', () => {}).end(stdin)
    const abort = () => {
      if (group && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); return } catch { /* 进程已退出 */ }
      }
      kill(child)
    }
    signal.addEventListener('abort', abort, { once: true })
    let file, hint, processError, work, verified = false
    const mismatch = () => { processError = CHANGED; abort() }
    const parts = new Map()
    // 两条管道各自解码，跨块字符、CRLF 和末尾无换行均由 readline 处理。
    for (const input of [child.stdout, child.stderr]) {
      const reader = createInterface({ input, crlfDelay: Infinity })
      reader.on('error', () => { processError = '读取 yt-dlp 输出失败'; abort() })
      reader.on('line', line => {
        if (signal.aborted || processError) return
        if (selection && input === child.stdout && line.startsWith(prefix)) {
          try {
            if (verified || line.length > 2 * 1024 * 1024) return mismatch()
            const record = JSON.parse(line.slice(prefix.length))
            if (!work) {
              if (!record || typeof record !== 'object' || Array.isArray(record)) return mismatch()
              work = record
            } else {
              if (!verifySelection(selection, work, record)) return mismatch()
              verified = true
            }
          } catch { mismatch() }
        } else if (line.startsWith(BYTES)) {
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
          if (selection && (!verified || file !== undefined)) return mismatch()
          try { file = JSON.parse(line.slice(FILE.length)) } catch { file = null }
        } else if (input === child.stderr && line.startsWith('ERROR:')) {
          hint = ytdlpErrorHint(line) || hint
        }
      })
    }
    // 等 close 而不是 exit：须待 stdout 尾行读取完、写文件的子进程已退出，方可收尾。
    child.once('error', err => { processError = `无法启动 yt-dlp：${err.code || 'spawn'}` })
    child.once('close', (code, reason) => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(new Error('已取消'))
      else if (processError) reject(new Error(processError))
      else if (selection && (code === 73 || code === 0 && !verified)) reject(new Error(CHANGED))
      else if (code !== 0) reject(new Error(`yt-dlp 下载失败 (${code ?? reason})${hint ? '：' + hint : ''}`))
      else resolveFile(file)
    })
  })
}

/** 独占临时目录隔离分片、混流和 MP3 转码。只在完成后提交，不覆盖同名成品。 */
export async function transferYtdlp({ url, video, audioOnly, soundTrack, multiple, dir, signal, item, kill, ffmpeg, ...runtime }) {
  signal.throwIfAborted()
  const format = formatArgs(video, audioOnly, soundTrack)
  const source = audioOnly ? soundTrack : video
  const selection = source?.[selectionKey]
  if (source?.work && !selection) throw new Error(CHANGED)
  // The bundled module additionally checks the same frozen rows synchronously
  // before transfer. Standalone CLIs cannot load our processor: never commit
  // their staging file without the two ordered records from this invocation.
  const prefix = selection && `VLENS_VERIFY_${randomUUID()} `
  const checks = selection ? ['--no-simulate', '--print', `after_filter:${prefix}${selectionTemplates.work}`,
    '--print', `before_dl:${prefix}${selectionTemplates.tracks}`] : []
  const root = resolve(dir)
  const stage = await mkdtemp(join(root, '.vlens-yt-'))
  try {
    const tag = !audioOnly && multiple ? (video.audioId ? ' [%(requested_formats.0.format_id)s]' : ' [%(format_id)s]') : ''
    const file = await withYtdlpSession({ ...runtime, selection }, url, [
      '--no-playlist', '--abort-on-error', '--abort-on-unavailable-fragments',
      '--progress', '--progress-delta', '0.25', '--progress-template', PROGRESS,
      '--progress-template', 'postprocess:VLENS_POST %(progress.postprocessor)s',
      '--print', `after_move:${FILE}%(filepath)j`, ...(ffmpeg ? ['--ffmpeg-location', ffmpeg] : []),
      ...checks, ...format, '-P', stage, '-o', `%(title).120B [%(id)s]${tag}.%(ext)s`,
    ], signal, invocation => runTransfer(invocation, item, signal, kill, selection, prefix))
    if (typeof file !== 'string' || !isAbsolute(file) || relative(stage, dirname(file)) !== '' || /\.(?:part|ytdl)$/i.test(file)) {
      throw new Error('yt-dlp 未报告有效的成品路径')
    }
    if (audioOnly && extname(file).toLowerCase() !== '.mp3') throw new Error('未生成 MP3，请检查 ffmpeg')
    const st = await lstat(file).catch(() => null)
    if (!st?.isFile() || !st.size) throw new Error('yt-dlp 成品不存在或为空')
    if (!audioOnly) await checkMeasurement(video,file,signal)
    const target = join(root, basename(file))
    item.file = await publishFile(file, target, signal)
    item.status = 'done'
    if (!item.parts[0].received) Object.assign(item.parts[0], { received: st.size, total: st.size })
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 })
  }
}

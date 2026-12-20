import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const windows = process.platform === 'win32'
const options = { windowsHide: true, timeout: 10000 }

/** Check that the candidate actually starts. All callers (including /state) see
 * the same binary or the same absence, not a mix of path guesses and probes. */
export async function findFfmpeg(hint, directories = []) {
  const candidates = [hint, ...directories, process.env.FFMPEG_PATH, 'ffmpeg']
  if (windows) candidates.push('C:\\ffmpeg\\bin', 'C:\\ProgramData\\chocolatey\\bin', join(homedir(), 'scoop', 'shims'))
  for (const candidate of new Set(candidates.filter(Boolean))) {
    try {
      let path = candidate
      if (!/[\\/]/.test(path)) {
        const { stdout } = await exec(windows ? 'where' : 'which', [path], options)
        path = stdout.split(/\r?\n/)[0].trim()
      }
      if (statSync(path).isDirectory()) path = join(path, windows ? 'ffmpeg.exe' : 'ffmpeg')
      if (!statSync(path).isFile()) continue
      const { stdout } = await exec(path, ['-hide_banner', '-version'], options)
      if (/^ffmpeg version/i.test(stdout)) return path
    } catch { /* Absent or not runnable: try the next configured location. */ }
  }
  return ''
}

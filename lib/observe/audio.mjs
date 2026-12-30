import childProcess from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fail as mediaFail, sampleClock } from './clock.mjs'
import { sampleBounds } from './wave.mjs'

// Only the owner of the verified local file supplies paths and executables. The
// caller maps separate tracks to this file's clock, not to its first audio sample.
const fail = code => Object.assign(new Error('Audio operation unavailable'), { code })
const local = p => typeof p === 'string' && isAbsolute(p) && !/^[\\/]{2}|[\x00-\x1f]/.test(p) && !p.slice(2).includes(':') &&
  (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(p))
const info = path => lstat(path).catch(() => null)
const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,wav,flac,mp3'

function validate({ span, duration, signal, audioChannel, waveSummary }) {
  if (signal?.aborted) throw fail('CANCELLED')
  if (audioChannel !== undefined && (!Number.isSafeInteger(audioChannel) || audioChannel < 1 || audioChannel > 32 ||
      (waveSummary && audioChannel > waveSummary.channels))) throw fail('INVALID_VIEW')
  if (!Array.isArray(span) || span.length !== 2 || !Number.isFinite(span[0]) || !Number.isFinite(span[1]) ||
      !Number.isFinite(duration) || span[0] < 0 || span[0] >= span[1] || span[1] > duration || span[1] > 1e9) throw fail('INVALID_INPUT')
  if (span[1] - span[0] > 60) throw fail('READ_LIMIT')
}

// Do not inherit tokens, proxies, PYTHONPATH or FFREPORT. Wait for close even on
// cancellation so that the media lease cannot expire under a live decoder.
function run(cmd, args, { signal, timeout, limit, pcm }) {
  const unavailable = pcm ? 'ASR_ENGINE_MISSING' : 'NO_DECODER'
  const failed = pcm ? 'ASR_FAILED' : 'AUDIO_DECODE_FAILED'
  const env = { HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
    TRANSFORMERS_OFFLINE: '1', DO_NOT_TRACK: '1', TOKENIZERS_PARALLELISM: 'false' }
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(fail('CANCELLED'))
    let proc, problem
    try {
      proc = childProcess.spawn(cmd, args, { windowsHide: true, env, stdio: [pcm ? 'pipe' : 'ignore', 'pipe', pcm ? 'ignore' : 'pipe'] })
    } catch { return reject(fail(unavailable)) }
    const stop = code => {
      if (problem) return
      problem = code
      proc.kill('SIGKILL')
    }
    const cancel = () => stop('CANCELLED')
    const timer = setTimeout(() => stop(pcm ? 'ASR_TIMEOUT' : 'AUDIO_TIMEOUT'), timeout)
    signal?.addEventListener('abort', cancel, { once: true })
    const out = [], stats = []
    function collect(stream, chunks, cap) {
      stream.on('error', () => stop(failed))
      stream.on('data', data => {
        if ((cap -= data.length) < 0) stop('READ_LIMIT')
        else if (!problem) chunks.push(data)
      })
    }
    collect(proc.stdout, out, limit)
    if (proc.stderr) collect(proc.stderr, stats, 4 * 1024 * 1024)
    proc.on('error', () => { problem ??= unavailable })
    proc.on('close', status => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (problem) return reject(fail(problem))
      if (pcm && status === 10) return reject(fail('ASR_ENGINE_MISSING'))
      if (pcm && status === 11) return reject(fail('ASR_MODEL_INVALID'))
      if (pcm && status === 12) return reject(fail('INVALID_VIEW'))
      if (status !== 0) return reject(fail(failed))
      resolve({ data: Buffer.concat(out), report: Buffer.concat(stats).toString('ascii') })
    })
    if (pcm) {
      proc.stdin.on('error', () => stop(failed))
      proc.stdin.end(pcm)
    }
  })
}

// Each astats record reports the cumulative per-channel sample count. No padding,
// collapsing gaps, or treating a missing interval as digital silence.
function measure(report, { first, stop, start, end, sampleRate, jitter }) {
  if (!report.trim()) mediaFail('AUDIO_GAP', { reason: 'AUDIO_COUNT', expected: stop - first, actual: 0, limit: 0 })
  const lines = report.trim().split(/\r?\n/)
  let samples = 0, peakDb, rmsDb, drift = 0, initial
  const value = (line, name) => {
    const prefix = `lavfi.astats.Overall.${name}=`
    if (!line?.startsWith(prefix)) throw fail('AUDIO_DECODE_FAILED')
    const raw = line.slice(prefix.length)
    if (raw === '-inf') return null
    if (!raw || !Number.isFinite(Number(raw))) throw fail('AUDIO_DECODE_FAILED')
    return Number(raw)
  }
  for (let i = 0; i < lines.length; i += 4) {
    const frame = /^frame:(\d+)\s+pts:(-?\d+)\s+pts_time:/.exec(lines[i])
    const pts = frame ? Number(frame[2]) : NaN
    if (!frame || Number(frame[1]) !== i / 4 || !Number.isSafeInteger(pts)) mediaFail('AUDIO_GAP', { reason: 'AUDIO_PTS' })
    const actual = pts - first, deviation = actual - samples
    if (Math.abs(deviation) > jitter) mediaFail('AUDIO_GAP', { reason: 'AUDIO_PTS', expected: samples, actual, limit: jitter })
    // Check absolute alignment above, but report changes *within* this cut.
    initial ??= deviation
    drift = Math.max(drift, Math.abs(deviation - initial))
    peakDb = value(lines[i + 1], 'Peak_level')
    rmsDb = value(lines[i + 2], 'RMS_level')
    const total = value(lines[i + 3], 'Number_of_samples')
    if (!Number.isSafeInteger(total) || total <= samples || (peakDb === null) !== (rmsDb === null)) throw fail('AUDIO_DECODE_FAILED')
    samples = total
  }
  if (first + samples !== stop) mediaFail('AUDIO_GAP', { reason: 'AUDIO_COUNT', expected: stop - first, actual: samples, limit: 0 })
  return { start, end, sampleRate, samples, peakDb, rmsDb, unit: 'dBFS', silent: peakDb === null, heard: false,
    ...(drift > 0 && { ptsDriftSamples: Math.round(drift * 1000) / 1000 }) }
}

// When the validated program clock is available, preserve absolute PTS and
// compute only differences from its common A/V origin. Container start_time can
// include unrelated streams; the edited audio end may exclude codec padding.
function sampleWindow(span, sampleRate, clock, shift = 0, summary) {
  let base = 0, at = i => i / sampleRate
  let jitter = Math.ceil(sampleRate / 1000), fromHead = false
  if (clock) {
    const { first, end, num, den, origin } = clock
    if (!Array.isArray(origin) || origin.length !== 2 || ![first, end, num, den, ...origin].every(Number.isSafeInteger) ||
        num <= 0 || den <= 0 || origin[1] <= 0 || end <= first) throw fail('SYNC_UNVERIFIED')
    if (!Number.isFinite(shift)) throw fail('SYNC_UNVERIFIED')
    const bounds = sampleBounds(clock, sampleRate)
    base = bounds.first
    jitter = bounds.jitter
    if (summary && (summary.sampleRate !== sampleRate || summary.firstPts !== first || summary.endPts !== end ||
        !Number.isSafeInteger(summary.samples) || summary.samples < 1 || Math.abs(summary.samples - bounds.expected) > bounds.tolerance)) {
      throw fail('SYNC_UNVERIFIED')
    }
    fromHead = !summary || !!summary.ptsDriftSamples || bounds.tick > 1
    const time = sampleClock(clock, sampleRate, shift)
    // A coarse container end is not a sample boundary. Only the verified
    // scan may substitute the exact number of presented samples for it.
    const until = summary ? time.at(summary.samples) : time.end
    if (span[0] < time.start || span[1] > until) mediaFail('AUDIO_GAP', { reason: 'AUDIO_TAIL' })
    at = time.at
  }
  const seconds = index => at(index - base)
  const [first, stop] = span.map(t => {
    let lo = 0, hi = Math.ceil((t - at(0)) * sampleRate) + 2
    if (!Number.isSafeInteger(hi) || hi < 1) throw fail('SYNC_UNVERIFIED')
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2)
      if (at(mid) < t) lo = mid + 1
      else hi = mid
    }
    return base + lo
  })
  if (![first, stop].every(Number.isSafeInteger)) throw fail('SYNC_UNVERIFIED')
  if (stop <= first) mediaFail('AUDIO_GAP', { reason: 'AUDIO_COUNT', expected: 1, actual: 0, limit: 0 })
  return { base, fromHead, first, stop, sampleRate, start: seconds(first), end: seconds(stop), jitter }
}

async function decode(file, { span, signal, ff, audioClock, audioOffset, waveSummary, audioChannel }, forAsr) {
  if (!local(file) || !(await info(file))?.isFile()) throw fail('INVALID_INPUT')
  if (ff !== 'ffmpeg' && !local(ff)) throw fail('NO_DECODER')
  const input = ['-nostdin', '-v', 'error', '-xerror', '-copyts', '-threads', '1', '-max_alloc', String(192 * 1024 * 1024),
    '-err_detect', 'crccheck+explode', '-max_streams', '8', '-protocol_whitelist', 'file', '-format_whitelist', formats, '-vn', '-sn', '-dn']
  if (!audioClock) input.push('-start_at_zero')
  // pan can silently return zeros for a nonexistent input. For a selected
  // channel use a zero-frame, single-stream AU header: fixed-width native
  // rate/channel counts, independent of FFmpeg's human-readable layout names.
  const selected = audioChannel !== undefined
  const format = selected ? ['-map_metadata', '-1', '-c:a', 'pcm_s16be', '-f', 'au'] : ['-c:a', 'copy', '-f', 'framecrc']
  const header = await run(ff, [...input, '-i', file, '-map', '0:a', '-frames:a', '0', ...format, 'pipe:1'],
    { signal, timeout: 10_000, limit: 65536 })
  if (header.report) throw fail('AUDIO_DECODE_FAILED')
  let rate
  if (selected) {
    if (header.data.length < 24 || header.data.toString('ascii', 0, 4) !== '.snd') throw fail('AUDIO_DECODE_FAILED')
    const channels = header.data.readUInt32BE(20)
    if (!channels || channels > 32) throw fail('UNSUPPORTED_MEDIA')
    if (waveSummary && channels !== waveSummary.channels) throw fail('SYNC_UNVERIFIED')
    if (audioChannel > channels) throw fail('INVALID_VIEW')
    rate = header.data.readUInt32BE(16)
  } else {
    const rates = [...header.data.toString('ascii').matchAll(/^#sample_rate \d+: (\d+)\r?$/gm)]
    if (rates.length !== 1) throw fail('UNSUPPORTED_MEDIA')
    rate = Number(rates[0][1])
  }
  if (!Number.isInteger(rate) || rate <= 0 || rate > 384000) throw fail('UNSUPPORTED_MEDIA')
  const window = sampleWindow(span, rate, audioClock, audioOffset, waveSummary)
  const { first, stop, base, fromHead } = window
  // Correct PTS and count do not prove identical PCM. Stateful codecs (e.g.
  // AAC perceptual noise substitution) can differ even after seconds of
  // preroll. Only seek formats with independently decodable frames and a
  // verified stable sample clock. Otherwise rebuild state up to the cut.
  const seek = waveSummary?.independentFrames === true && !fromHead && span[0] >= 3 && first >= 3 * rate
  if (seek) {
    if (audioClock) input.push('-seek_timestamp', '1', '-noaccurate_seek')
    input.push('-ss', String(Math.floor(first / rate) - 2))
  }
  // A PTS trim after an early short packet can return exactly the requested
  // count but the wrong samples. On a sequential read, trim by ordinal
  // relative to the first decoded sample, excluding the first sample at
  // or beyond the stop. Preserve original PTS for the discontinuity check.
  // No prefix PCM enters astats, channel mapping or ASR.
  const trim = audioClock && !seek ? `atrim=start_sample=${first - base}:end_sample=${stop - base}`
    : `atrim=start_pts=${first}:end_pts=${stop},atrim=end_sample=${stop - first}`
  const filters = ['asettb=1/sr', trim, 'aformat=sample_fmts=dbl',
    ...(selected ? [`pan=mono|c0=c${audioChannel - 1}`] : []),
    'ametadata=mode=delete', 'astats=metadata=1:measure_perchannel=none:measure_overall=Peak_level+RMS_level+Number_of_samples',
    "ametadata=mode=print:file='pipe\\:2':direct=1"]
  // Always measure native-rate samples before any ASR downmix/resampling.
  if (forAsr) filters.push('aresample=16000')
  const output = forAsr ? ['-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'] : ['-f', 'null', '-']
  const { data, report } = await run(ff, [...input, '-i', file, '-map', '0:a:0', '-af', filters.join(','), ...output],
    { signal, timeout: 30_000, limit: 4 * 1024 * 1024 })
  const stats = measure(report, window)
  if (forAsr && (!data.length || data.length % 4 || Math.abs(data.length / 4 - stats.samples * 16000 / rate) > 1)) {
    mediaFail('AUDIO_GAP', { reason: 'AUDIO_COUNT', expected: Math.round(stats.samples * 16000 / rate), actual: Math.floor(data.length / 4), limit: 1 })
  }
  return { stats, data }
}

export async function inspectAudio(file, options = {}) {
  validate(options)
  return (await decode(file, options, false)).stats
}

// Pass a bounded in-memory array, never the source file, a URL, or a model ID.
// A local tokenizer is mandatory: some faster-whisper versions otherwise try
// Tokenizer.from_pretrained independently of local_files_only.
const worker = `
import json, os, sys
def deny_network(event, args):
    if event.startswith('socket.'):
        raise PermissionError()
sys.addaudithook(deny_network)
pcm = sys.stdin.buffer.read()
try:
    import numpy as np, faster_whisper as fw
except Exception:
    sys.exit(10)
path = sys.argv[1]
try:
    if not os.path.isfile(os.path.join(path, 'tokenizer.json')):
        sys.exit(11)
    model = fw.WhisperModel(path, local_files_only=True, device='cpu', cpu_threads=4)
    if model.feature_extractor.sampling_rate != 16000:
        sys.exit(11)
except Exception:
    sys.exit(11)
language = sys.argv[2] or None
if language and language not in model.supported_languages:
    sys.exit(12)
# Align segment boundaries to the decoded speech, without a vocabulary supplied
# by the caller. Nothing outside this requested PCM interval is read by ASR.
segments, meta = model.transcribe(np.frombuffer(pcm, dtype='<f4'), language=language,
    task='transcribe', word_timestamps=True, condition_on_previous_text=False)
events = []
for s in segments:
    event = dict(start=float(s.start), end=float(s.end), text=s.text,
                 avgLogProb=float(s.avg_logprob), noSpeechProbability=float(s.no_speech_prob))
    if sys.argv[3] == 'words':
        event['words'] = [dict(text=w.word, start=float(w.start), end=float(w.end), probability=float(w.probability))
                          for w in (s.words or [])]
    events.append(event)
print(json.dumps(dict(version=fw.__version__, language=meta.language,
      languageProbability=float(meta.language_probability), events=events), allow_nan=False))
`

const probability = n => Number.isFinite(n) && n >= 0 && n <= 1
const unsafe = /[\x00-\x1f\x7f]|https?:|\/\/|[a-z]:\\|\\\\|\b(?:authorization|cookie|sessdata|bili_jct|dedeuserid|buvid3|ttwid|sessionid(?:_ss)?|web_session|api[_-]?key|\w*token|sig(?:nature)?)["']?\s*[:=：]|\b(?:bearer|basic)\s+[\w+./=-]+/i
function transcript(data, start, end, words) {
  let raw
  try { raw = JSON.parse(data) } catch { throw fail('ASR_RESULT_INVALID') }
  if (typeof raw?.version !== 'string' || !/^\d+(?:\.\d+){1,3}$/.test(raw.version) ||
      typeof raw.language !== 'string' || !/^[a-z]{2,3}$/.test(raw.language) ||
      !probability(raw.languageProbability) || !Array.isArray(raw.events)) throw fail('ASR_RESULT_INVALID')
  if (raw.events.length > 64) throw fail('READ_LIMIT')
  let last = 0, length = 0, units = 0
  const events = raw.events.map(s => {
    if (!Number.isFinite(s?.start) || !Number.isFinite(s.end) || s.start < last || start + s.start >= end || s.end <= s.start ||
        !Number.isFinite(s.avgLogProb) || !probability(s.noSpeechProbability) || typeof s.text !== 'string' ||
        !s.text.trim() || !s.text.isWellFormed() || unsafe.test(s.text)) throw fail('ASR_RESULT_INVALID')
    if ((length += s.text.length) > 2000) throw fail('READ_LIMIT')
    last = s.start
    const event = { start: start + s.start, end: Math.min(start + s.end, end), text: s.text,
      avgLogProb: s.avgLogProb, noSpeechProbability: s.noSpeechProbability, endClipped: start + s.end > end }
    if (words) {
      if (!Array.isArray(s.words) || s.words.map(w => w?.text).join('') !== s.text) throw fail('ASR_RESULT_INVALID')
      if ((units += s.words.length) > 128) throw fail('READ_LIMIT')
      let at = s.start
      event.words = s.words.map(w => {
        // Boundaries are estimates. Some characters share a boundary; never
        // invent positive duration or let a token point beyond the leased span.
        if (!Number.isFinite(w?.start) || !Number.isFinite(w.end) || w.start < at || w.start > w.end || w.end > s.end ||
            start + w.start >= end || !probability(w.probability) || typeof w.text !== 'string' || !w.text ||
            !w.text.isWellFormed()) throw fail('ASR_RESULT_INVALID')
        at = w.end
        return { text: w.text, start: start + w.start, end: Math.min(start + w.end, end), probability: w.probability }
      })
    }
    return event
  })
  if (unsafe.test(events.map(e => e.text).join(''))) throw fail('ASR_RESULT_INVALID')
  return { engine: 'faster-whisper', version: raw.version, language: raw.language, languageProbability: raw.languageProbability,
    start, end, timing: 'estimated', events, heard: false }
}

export async function modelPresent(dir) {
  if (!local(dir) || !(await info(dir))?.isDirectory()) return false
  for (const name of ['model.bin', 'config.json', 'tokenizer.json']) {
    const file = await info(join(dir, name))
    if (!file?.isFile() || !file.size) return false
  }
  return true
}

export async function transcribeSpan(file, options = {}) {
  validate(options)
  const { modelDir, python = 'python', signal, span, language, words = false } = options
  if (language !== undefined && (typeof language !== 'string' || !/^[a-z]{2,3}$/.test(language))) throw fail('INVALID_VIEW')
  if (typeof words !== 'boolean') throw fail('INVALID_VIEW')
  if (!await modelPresent(modelDir)) throw fail('ASR_MODEL_MISSING')
  if (!local(python) && python !== 'python' && python !== 'python3') throw fail('ASR_ENGINE_MISSING')
  const { stats, data: pcm } = await decode(file, options, true)
  const { start } = stats, end = Math.min(span[1], stats.end)
  if (stats.silent) return { engine: 'ffmpeg/astats', start, end, skipped: 'digital_silence', events: [], heard: false }
  // Opposite polarity, discarded channels or resampling can erase nonzero
  // samples. Test the actual model input (including -0); never call it a
  // silent source or infer anything about speech from a threshold.
  let nonzero = false
  for (let i = 0; i < pcm.length; i += 4) {
    const value = pcm.readFloatLE(i)
    if (!Number.isFinite(value)) throw fail('AUDIO_DECODE_FAILED')
    if (value !== 0) nonzero = true
  }
  if (!nonzero) return { engine: 'ffmpeg', start, end, skipped: 'asr_input_silence', events: [], heard: false }
  const { data } = await run(python, ['-I', '-B', '-X', 'utf8', '-c', worker, modelDir, language ?? '', words ? 'words' : 'segments'],
    { signal, pcm, timeout: 120_000, limit: 128 * 1024 })
  const result = transcript(data, start, end, words)
  if (language) {
    if (language !== result.language) throw fail('ASR_RESULT_INVALID')
    // The engine assigns probability 1 to a forced language; not an estimate.
    delete result.languageProbability
    result.languageSpecified = true
  }
  return result
}

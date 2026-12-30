import assert from 'node:assert/strict'
import childProcess, { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'vlens-audio-'))
process.env.DSH_HOME = join(root, 'home')
process.env.VLENS_WORK_DIR = join(root, 'work')
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
const { inspectAudio, transcribeSpan } = await import('../lib/observe/audio.mjs')
const ff = 'ffmpeg', modelDir = join(root, 'model placeholder')
const call = { ff, span: [0, 1], duration: 5 }
const hasFf = spawnSync(ff, ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0
const actual = { skip: hasFf ? false : 'FFmpeg not installed' }

// The only locally constructed container is all-zero signed PCM, never a tone
// or speech. It distinguishes digital silence from a missing or truncated track.
const silent = join(root, 'boundary.wav')
const size = 5 * 44100 * 2, wav = Buffer.alloc(44 + size)
wav.write('RIFF'); wav.writeUInt32LE(36 + size, 4); wav.write('WAVEfmt ', 8)
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28); wav.writeUInt16LE(2, 32)
wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(size, 40)
writeFileSync(silent, wav)
mkdirSync(modelDir)
for (const name of ['config.json', 'model.bin', 'tokenizer.json']) writeFileSync(join(modelDir, name), 'test placeholder')

// Optional BSD-licensed SciPy io.tests fixtures. Only access the known upstream
// test vectors under the installed interpreter; never accept a user media path.
const lib = spawnSync('python', ['-I', '-B', '-X', 'utf8', '-c', "import sysconfig; print(sysconfig.get_path('purelib'))"],
  { windowsHide: true, encoding: 'utf8', timeout: 5000 })
function scipy(name, digest) {
  if (lib.status !== 0) return
  const path = join(lib.stdout.trim(), 'scipy', 'io', 'tests', 'data', name)
  try {
    if (createHash('sha256').update(readFileSync(path)).digest('hex') === digest) return path
  } catch { /* optional fixture absent */ }
}
const levels = scipy('test-8000Hz-le-3ch-5S-24bit.wav', 'c82bf4ba1faec7fb2426cc5e3a3ce88346019376503bf930e4724732ab55c88d')
const vector = scipy('test-44100Hz-le-1ch-4bytes.wav', 'f6a4c2be981dcf7ada79c54dd558a08073e742305fe3bc665e877d8820ec1229')

test('invalid intervals, remote inputs, cancellation and missing offline assets fail before launching a process', async t => {
  const mock = t.mock.method(childProcess, 'spawn', () => assert.fail('unexpected launch'))
  for (const span of [null, [], [0, 0], [-1, 2], [1, '2'], [1, 6], [0, NaN], [0, Infinity], [0, 1, 2]]) {
    await assert.rejects(inspectAudio(silent, { ...call, span }), { code: 'INVALID_INPUT' })
  }
  await assert.rejects(inspectAudio(silent, { ...call, span: [0, 61], duration: 61 }), { code: 'READ_LIMIT' })
  await assert.rejects(inspectAudio('https://fixture.invalid/a', call), { code: 'INVALID_INPUT' })
  await assert.rejects(inspectAudio(silent, { ...call, signal: AbortSignal.abort() }), { code: 'CANCELLED' })
  const incomplete = join(root, 'no-tokenizer')
  mkdirSync(incomplete)
  for (const name of ['config.json', 'model.bin']) writeFileSync(join(incomplete, name), 'test placeholder')
  for (const path of [undefined, 'tiny', '//remote/share', join(root, 'missing'), incomplete]) {
    await assert.rejects(transcribeSpan(silent, { ...call, modelDir: path }), { code: 'ASR_MODEL_MISSING' })
  }
  assert.equal(mock.mock.callCount(), 0)
})

test('real FFmpeg: exact zero, fractional sample boundaries, input seek and no padding past EOF', actual, async () => {
  const result = await inspectAudio(silent, { ...call, span: [0.07, 0.25] })
  assert.deepEqual(result, { start: 0.07, end: 0.25, sampleRate: 44100, samples: 7938,
    peakDb: null, rmsDb: null, unit: 'dBFS', silent: true, heard: false })
  assert.equal((await inspectAudio(silent, { ...call, span: [3.07, 4.01] })).samples, 41454)
  await assert.rejects(inspectAudio(silent, { ...call, span: [4, 6], duration: 6 }), { code: 'AUDIO_GAP' })
  await assert.rejects(inspectAudio(silent, { ...call, span: [0.1 / 44100, 0.9 / 44100] }), { code: 'AUDIO_GAP' })
  const skipped = await transcribeSpan(silent, { ...call, modelDir, python: join(root, 'must-not-start') })
  assert.deepEqual(skipped, { engine: 'ffmpeg/astats', start: 0, end: 1, events: [], skipped: 'digital_silence', heard: false })
})

test('real PCM with a simulated shared clock: do not zero a late track or decode past the edited end', actual, async () => {
  const audioClock = { first: 0, end: 4 * 44100, num: 1, den: 44100, origin: [-3, 10] }
  const options = { ...call, audioClock }
  await assert.rejects(inspectAudio(silent, { ...options, span: [0, 0.3] }), { code: 'AUDIO_GAP' })
  await assert.rejects(inspectAudio(silent, { ...options, span: [4, 4.31] }), { code: 'AUDIO_GAP' })
  const late = await inspectAudio(silent, { ...options, span: [0.3, 0.31] })
  assert.deepEqual([late.start, late.end, late.samples], [0.3, 0.31, 441])
  assert.equal((await inspectAudio(silent, { ...options, span: [3.5, 4.3] })).samples, 35280)
})

test('real FFmpeg: SciPy 24-bit 3-channel hand-coded samples match analytical dBFS across channels', actual, async t => {
  if (!levels) return t.skip('SciPy io.tests 24-bit vector absent')
  const duration = 5 / 8000
  const result = await inspectAudio(levels, { ff, duration, span: [1 / 8000, 4 / 8000] })
  assert.equal(result.samples, 3)
  assert.equal(result.heard, false)
  assert.equal(result.silent, false)
  assert.ok(Math.abs(result.peakDb - 20 * Math.log10(0.5)) < 1e-6)
  const lsb = 2 ** -23
  const power = 2 * (0.5 ** 2 + (0.5 - lsb) ** 2 + lsb ** 2) / 9
  assert.ok(Math.abs(result.rmsDb - 10 * Math.log10(power)) < 1e-6)
  const mid = await inspectAudio(levels, { ff, duration, span: [1.5 / 8000, 2.5 / 8000] })
  assert.ok(mid.silent && mid.samples === 1 && mid.start === 2 / 8000 && mid.end === 3 / 8000)
})

test('real FFmpeg: a local playlist is not a media file; errors do not echo paths', actual, async () => {
  const path = join(root, 'private-name.m3u8')
  writeFileSync(path, '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nboundary.wav\n#EXT-X-ENDLIST\n')
  await assert.rejects(inspectAudio(path, call), e => e.code === 'AUDIO_DECODE_FAILED' && !e.message.includes('private-name'))
  await assert.rejects(inspectAudio(silent, { ...call, ff: join(root, 'private-binary') }), { code: 'NO_DECODER' })
})

test('cancelling a live subprocess waits for close rather than releasing its file early', async t => {
  const controller = new AbortController()
  let closed = false
  t.mock.method(childProcess, 'spawn', (_cmd, _args, opts) => {
    const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], opts)
    proc.once('spawn', () => controller.abort())
    proc.once('close', () => { closed = true })
    return proc
  })
  await assert.rejects(inspectAudio(silent, { ...call, signal: controller.signal }), { code: 'CANCELLED' })
  assert.equal(closed, true)
})

// This is a protocol test, NOT speech recognition. Exercise the production
// Python runner, NumPy conversion and real FFmpeg segment, replacing the ASR module.
const stub = `
import os, sys, types
assert sys.flags.isolated and sys.dont_write_bytecode
assert os.environ['HF_HUB_OFFLINE'] == '1' and os.environ['HF_HUB_DISABLE_TELEMETRY'] == '1'
assert not any(k in os.environ for k in ('PYTHONPATH', 'HF_TOKEN', 'HTTP_PROXY', 'FFREPORT'))
ns = types.SimpleNamespace
class Stub:
    feature_extractor = ns(sampling_rate=16000)
    supported_languages = ['zh', 'en']
    def __init__(self, path, *, local_files_only, device, cpu_threads):
        assert path == sys.argv[1] and local_files_only and device == 'cpu'
    def transcribe(self, raw, *, task, condition_on_previous_text, word_timestamps, language):
        assert raw.dtype == '<f4' and raw.ndim == 1 and 959 <= len(raw) <= 961
        assert task == 'transcribe' and not condition_on_previous_text and word_timestamps
        assert language == (sys.argv[2] or None)
        event = ns(start=0.01, end=0.07, text='协议替身', avg_logprob=-0.7, no_speech_prob=0.1)
        event.words = [ns(word='协议', start=0.01, end=0.02, probability=0.7), ns(word='替身', start=0.02, end=0.07, probability=0.3)]
        return iter([event]), ns(language='zh', language_probability=0.9)
sys.modules['faster_whisper'] = ns(WhisperModel=Stub, __version__='0.0.0')
`
test('real decode + isolated Python, fake ASR only: restricted span, time rebasing, unsafe and invalid events', actual, async t => {
  if (!vector) return t.skip('SciPy io.tests vector absent; no model or fixture downloaded')
  const options = { ff, span: [0.02, 0.08], duration: 0.1, modelDir, python: 'python' }
  let prelude = stub
  t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    if (cmd !== 'python') return spawn(cmd, args, opts)
    assert.ok(!args.includes(vector))
    const i = args.indexOf('-c') + 1
    args[i] = prelude + args[i]
    return spawn(cmd, args, opts)
  })
  const result = await transcribeSpan(vector, options)
  assert.deepEqual(result, { engine: 'faster-whisper', version: '0.0.0', start: 0.02, end: 0.08, language: 'zh',
    languageProbability: 0.9, timing: 'estimated', heard: false, events: [{ start: 0.03, end: 0.08,
      text: '协议替身', avgLogProb: -0.7, noSpeechProbability: 0.1, endClipped: true }] })
  const forced = await transcribeSpan(vector, { ...options, language: 'zh' })
  assert.equal(forced.languageSpecified, true)
  assert.equal('languageProbability' in forced, false)
  const detailed = await transcribeSpan(vector, { ...options, words: true })
  assert.deepEqual(detailed.events[0].words, [
    { text: '协议', start: 0.03, end: 0.04, probability: 0.7 }, { text: '替身', start: 0.04, end: 0.08, probability: 0.3 },
  ])
  await assert.rejects(transcribeSpan(vector, { ...options, language: 'en' }), { code: 'ASR_RESULT_INVALID' })
  for (const language of ['zh-CN', 'zzz', 'zh\n', 1, '']) {
    await assert.rejects(transcribeSpan(vector, { ...options, language }), { code: 'INVALID_VIEW' })
  }
  for (const change of [["word='替身'", "word='错字'"], ['probability=0.3', 'probability=2'], ['start=0.02', 'start=0.01']]) {
    prelude = stub.replace(...change)
    await assert.rejects(transcribeSpan(vector, { ...options, words: true }), { code: 'ASR_RESULT_INVALID' })
  }
  for (const [invalid, code] of [
    [stub.replace('协议替身', 'Cookie: private-fixture'), 'ASR_RESULT_INVALID'],
    [stub.replace('start=0.01', 'start=-1'), 'ASR_RESULT_INVALID'],
    [stub.replace('sampling_rate=16000', 'sampling_rate=8000'), 'ASR_MODEL_INVALID'],
    [stub.replace('iter([event])', 'iter([event] * 65)'), 'READ_LIMIT'],
    ["import sys; sys.modules['faster_whisper'] = None\n", 'ASR_ENGINE_MISSING'],
  ]) {
    prelude = invalid
    await assert.rejects(transcribeSpan(vector, options), e => e.code === code && !e.message.includes('private-fixture'))
  }
})

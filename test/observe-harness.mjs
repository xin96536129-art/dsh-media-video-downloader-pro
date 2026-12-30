// Standalone offline harness. This module must run before the plugin is loaded.
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'

export const root = await mkdtemp(join(tmpdir(), 'vlens-local-'))
export const inbox = join(root, 'inbox')
export const home = join(root, 'home')
Object.assign(process.env, { DSH_HOME: home, TEMP: root, TMP: root, HOME: root, USERPROFILE: root,
  VLENS_WORK_DIR: join(root, 'work'), VLENS_OBSERVE_INBOX: inbox, VLENS_NO_AUTOPRUNE: '1' })
delete process.env.VLENS_WHISPER_MODEL_DIR
delete process.env.VLENS_WHISPER_PYTHON
const nativeFetch = globalThis.fetch
export const calls = []
globalThis.fetch = async () => { calls.push('fetch'); throw new Error('offline') }
export const sha = data => createHash('sha256').update(data).digest('hex')
export async function manifest(name, data) {
  const dir = join(inbox, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(data))
  return 'inbox:' + name
}
export async function original(name, file, bytes) {
  const dir = join(inbox, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, file), bytes)
  return { file, sha256: sha(await readFile(join(dir, file))) }
}
export async function cleanup() {
  globalThis.fetch = nativeFetch
  await rm(root, { force: true, recursive: true, maxRetries: 5 })
  assert.deepEqual(calls, [])
}

export function participant() {
  const id = randomUUID(), config = { provider: 'offline', model: 'image' }
  return { id, options: config, model: { current: () => config }, session: { id, requestHeader: () => ({ config }) } }
}

export async function harness() {
  const { apply } = await import('../lib/index.js')
  const hooks = new Map(), jobs = new Map(), saved = new Map(), approvals = [], tools = {}, stops = []
  const agent = participant()
  const services = {
    approval: { request({ reason }) { approvals.push(reason); return 'allowed-once' } },
    jobs: { start({ run, owner }) {
      const id = `job-${randomUUID()}`
      jobs.set(id, { owner, ...run({ id, updateProgress() {} }) })
      return id
    } },
    llm: { resolveModelInfo: (_, model) => ({ inputModalities: model === 'image' ? ['text', 'image'] : ['text'] }) },
    attachments: {
      imageLimits: { mediaTypes: ['image/png', 'image/jpeg'], maxImagesPerMessage: 6,
        maxImageBytes: 8 << 20, maxMessageImageBytes: 12 << 20, maxImagePixels: 36000000, maxImageDimension: 12000 },
      saveImages: images => images.map(({ data, name, mediaType }) => {
        assert.equal(mediaType, 'image/png')
        const attachmentId = 'sha256:' + sha(data)
        saved.set(attachmentId, data)
        return { attachmentId, name, mediaType, bytes: data.length, width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
      }),
    },
  }
  apply({ effect(fn) { const stop = fn(); if (stop) stops.push(stop) }, on(name, fn) {
    const prior = hooks.get(name)
    hooks.set(name, prior ? (...args) => { prior(...args); return fn(...args) } : fn)
  },
    tools: { register(def) { tools[def.name] = def } }, get: key => services[key] })
  const tool = tools.video_observe
  const call = (args, owner = agent, signal = new AbortController().signal) => tool.execute(args, { agent: owner, callId: randomUUID(), signal })
  async function start(source, signal) {
    const result = await call({ action: 'open', source }, agent, signal)
    assert.ok(result.ok, result.message)
    assert.deepEqual(Object.keys(result).sort(), ['jobId', 'message', 'ok'])
    assert.equal(jobs.get(result.jobId).owner, agent.id)
    return result.jobId
  }
  async function ready(source) {
    const id = await start(source), result = await jobs.get(id).done
    assert.equal(result.status, 'completed', result.detail)
    return JSON.parse(result.result).mediaId
  }
  async function page(id, view, more) {
    const args = { action: 'read', id, view, ...more }
    const result = await call(args)
    assert.ok(result.ok, result.message)
    const [text, ...images] = tool.output.render(args, result)
    assert.ok(images.every(block => block.type === 'image' && saved.has(block.attachment.attachmentId)))
    return { ...JSON.parse(text.text.split('\n')[1]), images: images.map(block => saved.get(block.attachment.attachmentId)) }
  }
  async function stop() { for (const dispose of stops.splice(0).reverse()) await dispose() }
  const lens = (args, owner = agent) => tools.video_lens.execute(args, { agent: owner, callId: randomUUID(), signal: new AbortController().signal })
  return { services, hooks, agent, approvals, jobs, saved, call, page, start, ready, stop, lens, tool }
}

/**
 * 后端接口测试台：模拟侧栏面板对 /api/video-lens/* 的调用。
 * 做法：把插件的 webServer.register 捕获下来，用伪造的 req/res 调 handler。
 */
import { pathToFileURL, fileURLToPath } from 'node:url'

// 冒烟脚本可能带着真实 DSH_HOME 运行：禁用启动自动清理，避免误删真实工作目录
process.env.VLENS_NO_AUTOPRUNE = '1'

const modPath = fileURLToPath(new URL('../lib/index.js', import.meta.url))
const mod = await import(pathToFileURL(modPath).href)

let routeHandler = null
const ctx = {
  effect: (fn) => { fn() },
  tools: { register: () => () => {} },
  get: (name) => {
    if (name === 'webServer') {
      return {
        register: (def) => { routeHandler = def; return () => {} },
      }
    }
    return undefined
  },
}

mod.apply(ctx)

if (!routeHandler) {
  console.error('FAIL: 没有注册 webServer 路由')
  process.exit(1)
}
console.log('=== 路由已注册 ===')
console.log('kind:', routeHandler.kind, ' path:', routeHandler.path)

function makeReq(method, url, body) {
  const chunks = body ? [Buffer.from(JSON.stringify(body), 'utf8')] : []
  return {
    method,
    url,
    async* [Symbol.asyncIterator]() {
      for (const c of chunks) yield c
    },
  }
}

function makeRes() {
  const out = { statusCode: 200, headers: {}, body: null }
  return {
    set statusCode(v) { out.statusCode = v },
    get statusCode() { return out.statusCode },
    setHeader: (k, v) => { out.headers[k.toLowerCase()] = v },
    end: (buf) => { out.body = buf },
    _out: out,
  }
}

async function call(method, path, body) {
  const req = makeReq(method, path, body)
  const res = makeRes()
  await routeHandler.handler(req, res, { principal: { kind: 'owner' }, signal: new AbortController().signal })
  const raw = res._out.body
  const isJson = String(res._out.headers['content-type'] || '').includes('json')
  let parsed = raw
  if (isJson && raw) {
    try { parsed = JSON.parse(raw.toString('utf8')) } catch { /* keep raw */ }
  }
  return { status: res._out.statusCode, type: res._out.headers['content-type'], data: parsed }
}

const which = process.argv[2]
if (!which) {
  console.log('\n（只做注册检查）')
  process.exit(0)
}

if (which === 'state') {
  const r = await call('GET', '/api/video-lens/state')
  console.log('\n=== /state ===')
  console.log('status:', r.status)
  console.log(JSON.stringify(r.data, null, 2))
} else if (which === 'probe') {
  const url = process.argv[3]
  const r = await call('POST', '/api/video-lens/probe', { url })
  console.log('\n=== /probe ===')
  console.log('status:', r.status, ' ok:', r.data.ok)
  console.log(r.data.message)
} else if (which === 'understand') {
  const url = process.argv[3]
  const interval = Number(process.argv[4]) || 0
  const r = await call('POST', '/api/video-lens/understand', { url, intervalSec: interval })
  console.log('\n=== /understand ===')
  console.log('status:', r.status, ' ok:', r.data.ok)
  console.log(r.data.message)
} else if (which === 'image') {
  const p = process.argv[3]
  const r = await call('GET', '/api/video-lens/image?p=' + encodeURIComponent(p))
  console.log('\n=== /image ===')
  console.log('status:', r.status, ' type:', r.type, ' bytes:', r.data ? r.data.length : 0)
} else if (which === 'list') {
  const r = await call('POST', '/api/video-lens/list', {})
  console.log('\n=== /list ===')
  console.log('status:', r.status, ' ok:', r.data.ok)
  console.log(r.data.message)
} else if (which === 'cleanup') {
  const r = await call('POST', '/api/video-lens/cleanup', {})
  console.log('\n=== /cleanup ===')
  console.log('status:', r.status, ' ok:', r.data.ok)
  console.log(r.data.message)
} else {
  console.log('unknown:', which)
}

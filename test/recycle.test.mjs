import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtemp, mkdir, link, lstat, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const base = await realpath(await mkdtemp(join(tmpdir(), 'vlens-recycle-')))
process.env.DSH_HOME = join(base, 'home')
process.env.DSH_PROFILE_DIR = join(base, 'profile')
process.env.VLENS_WORK_DIR = join(base, 'work')
process.env.VLENS_OBSERVE_INBOX = join(base, 'inbox')
const { recycleFile } = await import('../lib/recycle.mjs')
const root = join(base, 'downloads'), path = join(root, "中文 & $('not code').mp4")
const guard = () => true
async function version(file) {
  const s = await lstat(file, { bigint: true })
  return [s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.size].join(':')
}

test('recycle: only an isolated file, owner and positive acknowledgement can commit', async t => {
  t.after(async () => { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(base, { recursive: true, force: true }) })
  await mkdir(root); await writeFile(path, 'fixture')
  const stamp = await version(path)
  const args = { root, path, stamp, guard }
  // Never pass the production bridge to a real process, even on Windows.
  const spawnSync = cp.spawnSync
  let launch, wire, respond, commits = 0
  const mock = t.mock.method(cp, 'spawn', (exe, argv, opts) => {
    launch = { exe, argv, opts }
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} })
    wire = ''
    child.stdin.on('data', data => { wire += data })
    child.stdin.on('end', () => { commits++; respond(child) })
    setImmediate(() => child.stdout.write('READY\r\n'))
    return child
  })
  syncBuiltinESMExports()
  const denied = overrides => assert.rejects(recycleFile({ ...args, ...overrides }), /手动定位/)
  if (process.platform !== 'win32') { await denied({}); assert.equal(mock.mock.callCount(), 0); return }
  for (const file of ['C:foo.mp4', '\\\\host\\share\\x.mp4', '\\\\?\\' + path, path + ':a.mp4', root + '\\..\\x.mp4',
    join(root, 'NUL.mp4'), join(root, 'a?.mp4'), join(root, 'x.mp4.'), join(root, 'a.exe'), join(root + '2', 'x.mp4')]) {
    await denied({ path: file })
  }
  await denied({ stamp: stamp + '0' }); await denied({ guard: () => false })
  for (const dir of [process.env.DSH_HOME, process.env.DSH_PROFILE_DIR, process.env.VLENS_WORK_DIR, process.env.VLENS_OBSERVE_INBOX]) {
    await mkdir(dir); const file = join(dir, 'x.mp4'); await writeFile(file, 'private')
    await denied({ root: base, path: file, stamp: await version(file) })
  }
  const alias = join(root, 'alias')
  await symlink(root, alias, 'junction'); await denied({ path: join(alias, path.slice(root.length + 1)) })
  const a = join(root, 'a.mp4'); await writeFile(a, 'fixture'); await link(a, join(root, 'b.mp4'))
  await denied({ path: a, stamp: await version(a) })
  assert.equal(mock.mock.callCount(), 0)

  let calls = 0
  await denied({ guard: () => ++calls === 1 })
  assert.equal(calls, 2); assert.equal(commits, 0)
  assert.equal(wire, Buffer.from(path).toString('base64') + '\n' + stamp + '\n')
  const source = Buffer.from(launch.argv.at(-1), 'base64').toString('utf16le')
  assert.ok(!source.includes(path)); assert.match(source, /FOFX_RECYCLEONDELETE/)
  assert.match(source, /TSF_DELETE_RECYCLE_IF_POSSIBLE/)
  // Compile and exercise the native preflight up to READY. Strip queue and
  // execution before launching; keep the original command length and refuse.
  const probe = source.replace(/      Verify\(item\); op\.DeleteItem[\s\S]*?    } finally /, s => '    } finally '.padStart(s.length))
    .replace('Console.Out.WriteLine("READY")', 'Require(PreDeleteItem(0,item) < 0 && PreDeleteItem(128,item) == 0); Console.Out.WriteLine("READY")')
  assert.doesNotMatch(probe, /\.DeleteItem\(|\.PerformOperations\(/)
  assert.ok(probe.length >= source.length)
  const result = spawnSync(launch.exe, [...launch.argv.slice(0, -1), Buffer.from(probe, 'utf16le').toString('base64')],
    { ...launch.opts, stdio: 'pipe', encoding: 'utf8', input: wire + 'DENY\n' })
  assert.equal(result.stdout?.trim(), 'READY', result.stderr?.slice(0, 500)); assert.equal(result.status, 1)

  respond = child => { child.emit('close', 0) }
  await denied({}) // clean process exit without a positive acknowledgement
  respond = child => { child.stdout.write('RECYCLED\r\n'); child.emit('close', 0) }
  await denied({}) // positive acknowledgement but file still present
  assert.equal(commits, 2)
  respond = async child => {
    await rename(path, join(root, 'simulated.mp4'))
    child.stdout.write('RECYCLED\r\n'); child.emit('close', 0)
  }
  assert.deepEqual(await recycleFile(args), { recycled: true })
  await writeFile(path, 'fixture'); await denied({}) // same name and size, different file
  assert.equal(commits, 3)
})

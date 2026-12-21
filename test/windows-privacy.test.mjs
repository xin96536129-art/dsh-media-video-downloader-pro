import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'
import { windowsPrivacy } from '../lib/windows-privacy.mjs'

test('Windows credential helper finishes without waiting for EOF on the parent pipe', async () => {
  if (process.platform !== 'win32') {
    assert.throws(() => windowsPrivacy('seal', Buffer.from('fixture')), /不可用/)
    return
  }
  const original = cp.spawn
  let writes = 0
  try {
    cp.spawn = (...args) => {
      const child = original(...args)
      // Simulate the still-open input handle observed on Windows with Node 22.
      child.stdin.end = data => {
        ++writes
        child.stdin.write(data)
        return child.stdin
      }
      child.once('exit', () => child.stdin.destroy())
      return child
    }
    syncBuiltinESMExports()
    const payload = randomBytes(32768)
    const sealed = await windowsPrivacy('seal', payload)
    assert.ok(!sealed.includes(payload))
    assert.ok((await windowsPrivacy('open', sealed)).equals(payload))
    assert.equal(writes, 2)
  } finally {
    cp.spawn = original
    syncBuiltinESMExports()
  }
})

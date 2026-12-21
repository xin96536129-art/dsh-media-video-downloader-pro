import { randomUUID } from 'node:crypto'
import { windowsPrivacy } from './windows-privacy.mjs'

// Keep one atomic commit for public settings and protected values. A session
// reference is meaningless outside this store and never contains the values.
export function secretStore(protect = windowsPrivacy) {
  let current
  async function read(record) {
    if (!record) return {}
    if (current && current.id === record.id && current.type === record.type) return current.values
    if (record.type === 'session') return {}
    try {
      if (record.type !== 'windows' || typeof record.id !== 'string') throw new Error()
      const data = await protect('open', Buffer.from(record.id, 'base64'))
      const value = JSON.parse(data.toString('utf8'))
      if (value.purpose !== 'video-lens/v1') throw new Error()
      const values = {}
      for (const key of ['biliCookie', 'cookieText', 'proxy']) {
        if (typeof value[key] === 'string' && value[key]) values[key] = value[key]
      }
      current = { ...record, values }
      return values
    } catch {
      throw new Error('无法解锁本地登录凭据，请切回保存时的 Windows 账户；原配置已保留')
    }
  }

  async function stage(values) {
    let record
    if (Object.keys(values).length) {
      if (current && JSON.stringify(current.values) === JSON.stringify(values)) {
        record = { type: current.type, id: current.id }
      } else if (process.platform === 'win32' && process.permission?.has('child') !== false) {
        try {
          const payload = Buffer.from(JSON.stringify({ purpose: 'video-lens/v1', ...values }))
          const encrypted = await protect('seal', payload)
          record = { type: 'windows', id: encrypted.toString('base64') }
        } catch { throw new Error('Windows 凭据保护不可用，未保存任何更改') }
      } else record = { type: 'session', id: randomUUID() }
    }
    // Do not replace the last working session on revocation, I/O error or abort.
    return { record, commit() { current = record && { ...record, values } } }
  }
  return { stage, read, clear() { current = undefined } }
}

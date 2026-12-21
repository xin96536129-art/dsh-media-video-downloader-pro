// 只驱动已有面板控制器和本地夹具。失败断言也不打印认证输入。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { code, fixture, loadClient } from './client-harness.mjs'

const endpoint = 'http://proxy.invalid:1234'
const protectedSettings = { proxy: endpoint, proxyProtected: true, secretStorage: 'windows' }

test('旧宿主返回的设置与系统代理都不会保留账号、路径、参数或片段', async () => {
  const f = fixture()
  const value = endpoint.replace('//', '//demo:fixture@') + '/internal?example=fixture#local'
  f.panel.settings.loadSettings()
  f.panel.settings.loadState()
  await f.reply('/settings', { ok: true, settings: { proxy: value } })
  await f.reply('/state', { ok: true, proxy: { source: 'system', url: value, alive: true } })
  assert.ok(f.state.settings.proxy === endpoint && f.state.status.proxy.url === endpoint)
  assert.ok(!f.state.proxyDraft)
})

test('代理只显示端点；读取、保存其他行和空白应用不会覆盖已有凭据', async () => {
  const f = fixture()
  f.panel.settings.loadSettings()
  await f.reply('/settings', { ok: true, settings: protectedSettings })
  assert.equal(f.state.proxyDraft, '')
  f.panel.settings.applyProxy()
  f.edit({ proxyDraft: '   ' })
  f.panel.settings.applyProxy()
  assert.equal(f.calls.length, 1)
  f.edit({ proxyDraft: 'editing', saveDirDraft: '/new' })
  f.panel.settings.saveHistoryDir()
  assert.deepEqual(Object.keys(f.at('/settings').body), ['downloadDir'])
  await f.reply('/settings', { ok: true, settings: { ...protectedSettings, downloadDir: '/new' } })
  assert.equal(f.state.proxyDraft, 'editing')
  f.panel.settings.clearProxy()
  assert.deepEqual(f.at('/settings').body, { proxy: '' })
  await f.reply('/settings', { ok: true, settings: { proxy: '', proxyProtected: false } })
  assert.equal(f.state.proxyDraft, '')
  assert.equal(f.state.settings.proxyProtected, false)
})

test('代理替换：失败不回显，成功清除本次输入而非之后的编辑', async () => {
  const value = endpoint.replace('//', '//demo:fixture@')
  const f = fixture({ proxyDraft: value })
  f.panel.settings.applyProxy()
  assert.ok(f.at('/settings').body.proxy === value)
  await f.reply('/settings', { ok: false, message: 'bad proxy ' + value })
  assert.ok(f.state.settingsErr && !f.state.settingsErr.includes(value))
  assert.equal(f.state.settingsSaved, '')
  f.edit({ proxyDraft: value })
  f.panel.settings.applyProxy()
  await f.reply('/settings', { ok: true })
  assert.ok(!f.state.proxyDraft, '无需等待重读完成')
  await f.reply('/settings', { ok: true, settings: protectedSettings })
  assert.equal(f.state.proxyDraft, '')
  f.edit({ proxyDraft: value })
  f.panel.settings.applyProxy()
  f.edit({ proxyDraft: 'next' })
  await f.reply('/settings', { ok: true, settings: protectedSettings })
  assert.equal(f.state.proxyDraft, 'next')
  assert.equal(f.state.settingsSaved, '')
})

test('保留鉴权提示，不将登录传输错误中的输入带回面板', async () => {
  const f = fixture({ proxyDraft: 'draft', cookieDraft: 'fixture' })
  f.panel.settings.applyProxy()
  await f.reply('/settings', { ok: false, message: f.t('ownerRequired') })
  assert.equal(f.state.settingsErr, f.t('ownerRequired'))
  f.panel.settings.saveBiliCookie()
  await f.reply('/login', new Error('echo: ' + f.state.cookieDraft))
  assert.ok(f.state.loginErr === f.t('loginFailed'))
  assert.equal(f.state.cookieSaving, false)
  f.panel.settings.resetView()
  assert.ok(!f.state.cookieDraft && !f.state.proxyDraft)
})

test('已导入的 Cookie 没有文件路径；仅明确清空才提交空路径', async () => {
  const f = fixture({ settings: { cookiesFile: '', hasImportedCookies: true, secretStorage: 'session' }, cookieDraft: 'draft' })
  f.panel.settings.applyCookieFile()
  assert.equal(f.calls.length, 0)
  f.panel.settings.clearImportedCookies()
  assert.deepEqual(f.at('/settings').body, { cookiesFile: '' })
  await f.reply('/settings', { ok: true, settings: { hasImportedCookies: false, secretStorage: 'none' } })
  assert.equal(f.state.cookieDraft, '')
  assert.equal(f.state.settings.hasImportedCookies, false)
  f.edit({ cookieFileDraft: '/external', cookieDraft: 'unused' })
  f.panel.settings.applyCookieFile()
  assert.deepEqual(f.at('/settings').body, { cookiesFile: '/external' })
  await f.reply('/settings', { ok: true, settings: { cookiesFile: '/external' } })
  assert.equal(f.state.cookieDraft, '')
  f.panel.settings.clearImportedCookies()
  assert.equal(f.calls.filter(c => c.body).length, 2, '不能用清空导入的动作误断开外部文件')
})

test('手动登录及切换浏览器互斥；成功清除旧草稿、提示和扫码轮询', async () => {
  const f = fixture({ cookieDraft: 'draft', browserDraft: 'edge' })
  const panel = f.panel.settings
  panel.saveBiliCookie(); panel.applyBrowser()
  assert.deepEqual(f.calls.map(c => c.route), ['/login'])
  await f.reply('/login', { ok: true, login: { login: true } })
  assert.equal(f.state.cookieDraft, '')
  f.edit({ cookieDraft: 'another' })
  f.panel.settings.startQr()
  await f.reply('/qr/start', { ok: true, key: 'fixture' })
  const duringQr = f.panel.settings
  duringQr.applyBrowser(); duringQr.saveBiliCookie()
  assert.equal(f.at('/login/browser').body.browser, 'edge')
  assert.equal(f.calls.filter(c => c.route === '/login').length, 1)
  await f.reply('/login/browser', { ok: true })
  assert.equal(f.state.cookieDraft, '')
  assert.equal(f.state.loginNote, '')
  assert.equal(f.state.qrState, 'idle')
  assert.equal(f.timers.size, 0)
})

test('代理与 B 站输入均遮罩；双语提示区分本机加密、内存、只读文件和退出范围', () => {
  for (const id of ['vlens-proxy', 'vlens-cookie']) {
    const field = code.split(`id: '${id}'`)[1]?.split('onChange:')[0]
    assert.ok(field?.includes("type: 'password'") && field.includes('autoComplete:') && field.includes('spellCheck: false'))
  }
  const { zh, en } = loadClient().capturedLocale.dicts
  for (const [key, cn, english] of [
    ['secretWindows', /Windows.*加密/, /Windows.*encrypt/i], ['secretSession', /内存/, /memory/i],
    ['cookieFileHint', /只读/, /read.only/i], ['logoutHint', /断开.*B 站/, /disconnect.*Bilibili/i],
    ['clearImported', /清空/, /clear/i], ['clearProxy', /清除/, /clear/i],
  ]) {
    assert.match(zh[key], cn)
    assert.match(en[key], english)
  }
})

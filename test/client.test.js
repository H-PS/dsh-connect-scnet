import assert from 'node:assert/strict'
import test from 'node:test'

test('client bundle registers all three configuration surfaces', async () => {
  let loaded
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        loaded = definition
      },
    },
  }
  await import('../client.js?test=1')
  assert.equal(loaded.id, 'dsh-connect-scnet')

  const react = {
    createElement: () => null,
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useState: (value) => [value, () => {}],
  }
  const module = loaded.factory((name) => {
    if (name === 'react') return react
    throw new Error(`unexpected require: ${name}`)
  })
  assert.deepEqual(module.inject, ['slots'])

  const registrations = []
  const ctx = {
    slots: {
      inject(name, callback) {
        callback()
        return () => {}
      },
      register(descriptor, component) {
        registrations.push({ descriptor, component })
        return () => {}
      },
    },
  }
  module.apply(ctx)
  assert.deepEqual(registrations.map((entry) => entry.descriptor.name), [
    'settings.section',
    'plugins.bundle.config',
    'plugins.row.config',
  ])
  assert.equal(typeof registrations[0].descriptor.inject, 'function')
  assert.equal(registrations[1].descriptor.key, 'dsh-connect-scnet')
  assert.equal(registrations[2].descriptor.key, 'dsh-connect-scnet#dsh-connect-scnet')
})

test('settings card renders the account pool state', async () => {
  let loaded
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        loaded = definition
      },
    },
  }
  await import('../client.js?test=2')
  const payload = {
    configured: true,
    accounts: [
      { id: 'legacy', label: '本机账号', active: true, enabled: true, apiKeyMasked: 'sk-1••••1234', hasApiKey: true, hasConsoleSession: true, probe: { label: '可用' }, quota: { totalBalance: 123 }, checkin: { ok: true, day: '2026-12-09', at: 1, error: '' } },
      { id: 'acct_b', label: '小号', active: false, enabled: true, apiKeyMasked: 'sk-2••••5678', hasApiKey: true, hasConsoleSession: true, sessionExpired: true, probe: { label: '未测试' }, quota: { totalBalance: 456 }, checkin: { ok: false, day: '', at: 0, error: '未配置控制台' } },
    ],
    config: { accountPool: true, autoCheckin: true, checkinMode: 'client', preferredModel: 'SCNet-Max' },
    state: { today: '2026-12-09', lastCheckinAt: 1, lastError: '' },
    quota: { preferredModel: 'SCNet-Max', preferredModelBalance: 123, credits: [{ resourceId: 'SCNet-Max', balance: 123, expireTime: '2026-12-16 00:00:00' }], daily: { claimed: true } },
    client: { running: true, pid: 1, exe: 'C:\\scnet.exe', cliExists: true, exeExists: true },
  }
  const values = [payload, false, '', '', '', '', '', '', '', false, false, 'C:\\scnet.exe', { status: 'waiting', message: '请在弹出的浏览器中登录 SCNet', browser: 'Microsoft Edge' }]
  let index = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useState: (initial) => {
      const value = values[index] ?? initial
      index += 1
      return [value, () => {}]
    },
  }
  const module = loaded.factory((name) => {
    if (name === 'react') return react
    throw new Error(`unexpected require: ${name}`)
  })
  let component
  module.apply({
    slots: {
      inject(_name, callback) { callback() },
      register(_descriptor, registered) { component = registered; return () => {} },
    },
  })
  const tree = component()
  assert.equal(tree.type, 'div')
  assert.equal(tree.children.length > 0, true)
  const rendered = JSON.stringify(tree)
  assert.match(rendered, /本机账号/)
  assert.match(rendered, /重新登录/)
  assert.match(rendered, /控制台会话已过期/)
  assert.doesNotMatch(rendered, /456/, 'inactive account quota should not be rendered in the pool list')
})

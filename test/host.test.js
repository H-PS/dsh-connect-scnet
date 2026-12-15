import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-scnet-test-'))
process.env.DSH_HOME = home

test('Config schema makes the provider namespace visible to DSH', async () => {
  const { Config } = await import('../index.js')
  assert.equal(Config.type, 'object')
  assert.equal(Config.dict.autoCheckin.meta.volatile, true)
  assert.equal(Config({}).checkinMode, 'client')
})

test('plugin apply registers provider, route and disposes cleanly', async () => {
  const { apply } = await import('../index.js')
  const disposers = []
  let route
  let adapterRegistered = false
  let providerDirectory
  const ctx = {
    logger: { info() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    llm: {
      registerAdapter(providers, adapter) {
        adapterRegistered = providers.includes('scnet') && typeof adapter.stream === 'function'
        return () => {}
      },
      registerConfigurableProviders(entries) {
        providerDirectory = entries
        return () => {}
      },
      registerModelDiscovery() {
        return () => {}
      },
    },
    webServer: {
      register(entry) {
        route = entry
        return () => {}
      },
    },
  }

  apply(ctx, { autoCheckin: false })
  assert.equal(adapterRegistered, true)
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/plugins/dsh-connect-scnet')
  assert.equal(route.auth, 'anonymous')
  assert.equal(providerDirectory[0].provider, 'scnet')
  assert.equal(fs.existsSync(path.join(home, '.scnet-connect.json')), true)

  const req = { url: '/plugins/dsh-connect-scnet/config', method: 'GET' }
  let body = ''
  const res = {
    headersSent: false,
    statusCode: 0,
    setHeader() {},
    end(chunk) { body = String(chunk) },
    destroy() {},
  }
  await route.handler(req, res)
  const payload = JSON.parse(body)
  assert.equal(payload.ok, true)
  assert.equal(payload.config.hasApiKey, false)

  const call = async (method, suffix, body) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const request = {
      url: `/plugins/dsh-connect-scnet${suffix}`,
      method,
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield* chunks },
    }
    let output = ''
    const response = {
      headersSent: false,
      statusCode: 0,
      setHeader() {},
      end(chunk) { output = String(chunk) },
      destroy() {},
    }
    await route.handler(request, response)
    return JSON.parse(output)
  }

  const added = await call('POST', '/accounts', { action: 'add', account: { label: '测试账号 A', apiKey: 'sk-test-a' } })
  assert.equal(added.ok, true)
  assert.equal(added.account.label, '测试账号 A')
  assert.equal(added.account.apiKey, undefined)
  assert.equal(added.account.consoleCookie, undefined)
  assert.equal(added.account.consoleToken, undefined)
  assert.equal(added.account.apiKeyMasked, 'sk-t••••st-a')
  assert.equal(added.config.accounts.length, 1)
  assert.equal(added.config.accounts[0].apiKey, undefined)
  assert.equal(added.config.accounts[0].hasApiKey, true)

  const second = await call('POST', '/accounts', { action: 'add', account: { label: '测试账号 B', apiKey: 'sk-test-b' } })
  assert.equal(second.config.accounts.length, 2)

  const status = await call('GET', '/status')
  assert.equal(status.accounts.length, 2)
  assert.equal(status.accounts[0].apiKey, undefined)
  assert.equal(status.configured, true)
  // Two enabled accounts and no proven client match: renewal has no target,
  // and the card must say so instead of promising a capture.
  assert.equal(status.accounts[0].session.renewable, false)
  assert.equal(status.accounts[0].session.renewedAt, 0)

  const selected = await call('POST', '/accounts', { action: 'select', id: second.account.id })
  assert.equal(selected.config.activeAccountId, second.account.id)
  assert.equal(selected.config.accountPool, false)

  const reset = await call('POST', '/accounts', { action: 'reset', id: second.account.id })
  assert.equal(reset.ok, true)

  const webLogin = await call('GET', '/browser-login')
  assert.equal(webLogin.status, 'idle')

  const badLogin = await call('POST', '/browser-login', { accountId: 'missing' })
  assert.equal(badLogin.ok, false)
  assert.match(badLogin.error, /账号不存在/)

  const removed = await call('POST', '/accounts', { action: 'remove', id: second.account.id })
  assert.equal(removed.config.accounts.length, 1)

  for (const dispose of disposers.reverse()) dispose()
})

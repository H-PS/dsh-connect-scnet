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

  for (const dispose of disposers.reverse()) dispose()
})

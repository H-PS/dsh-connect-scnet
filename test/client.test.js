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

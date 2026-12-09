import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_BASE_URL, maskSecret, normalizeConfig, publicConfig, redactMessage, todayKey } from '../lib/config.js'

test('normalizeConfig fills safe defaults', () => {
  const config = normalizeConfig({})
  assert.equal(config.baseUrl, DEFAULT_BASE_URL)
  assert.equal(config.autoCheckin, true)
  assert.equal(config.checkinMode, 'client')
  assert.equal(config.preferredModel, 'SCNet-Max')
  assert.equal(config.apiKey, '')
})

test('normalizeConfig rejects invalid checkin mode and clamps retry', () => {
  const config = normalizeConfig({ checkinMode: 'bogus', checkinRetryMinutes: 1 })
  assert.equal(config.checkinMode, 'off')
  assert.equal(config.checkinRetryMinutes, 5)
})

test('publicConfig never exposes secrets', () => {
  const config = normalizeConfig({ apiKey: 'sk-1234567890', consoleCookie: 'Token=abc', consoleToken: 'jwt' })
  const visible = publicConfig(config)
  assert.equal(visible.hasApiKey, true)
  assert.equal(visible.apiKeyMasked, 'sk-1••••7890')
  assert.equal('apiKey' in visible, false)
  assert.equal('consoleCookie' in visible, false)
  assert.equal('consoleToken' in visible, false)
  assert.equal(visible.hasConsoleCookie, true)
  assert.equal(visible.accounts.length, 1)
  assert.equal(visible.accounts[0].apiKey, undefined)
  assert.equal(visible.accounts[0].hasApiKey, true)
})

test('redactMessage removes credentials quoted by upstream errors', () => {
  const text = redactMessage('bad key sk-1234567890; Cookie: Token=secret; accountId: 1234567890123456789; Token=eyJfixture')
  assert.equal(/sk-1234567890/.test(text), false)
  assert.equal(/secret/.test(text), false)
  assert.equal(/1234567890123456789/.test(text), false)
  assert.equal(/eyJhbGci/.test(text), false)
})

test('normalizeConfig keeps explicit accounts and defaults the pool on', () => {
  const config = normalizeConfig({
    apiKey: 'sk-legacy',
    accounts: [
      { label: 'A', apiKey: 'sk-a' },
      { label: 'B', apiKey: 'sk-b', enabled: false },
    ],
  })
  assert.equal(config.accountPool, true)
  assert.equal(config.accounts.length, 2)
  assert.equal(config.accounts[1].enabled, false)
  assert.equal(config.apiKey, 'sk-legacy')
  const visible = publicConfig(config)
  assert.equal(visible.accounts.length, 2)
  assert.equal(visible.hasApiKey, true)
  assert.equal(visible.accountPool, true)
  assert.equal(visible.activeAccountId, config.accounts[0].id)
  assert.equal(config.accounts[0].enabled, true)
})

test('maskSecret handles short and empty values', () => {
  assert.equal(maskSecret(''), '')
  assert.equal(maskSecret('abc'), '••••')
  assert.equal(maskSecret('sk-1234567890'), 'sk-1••••7890')
})

test('todayKey uses the local calendar day', () => {
  assert.equal(todayKey(new Date(2026, 11, 9, 0, 5)), '2026-12-09')
  assert.equal(todayKey(new Date(2026, 0, 1, 23, 59)), '2026-01-01')
})

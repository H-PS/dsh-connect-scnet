import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_BASE_URL, maskSecret, normalizeConfig, publicConfig, todayKey } from '../lib/config.js'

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

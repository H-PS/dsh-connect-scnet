import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ACCOUNT_COOLDOWN_MS,
  accountIdForKey,
  effectiveAccounts,
  failureFromStatus,
  mergeProbe,
  normalizeAccount,
  pickAccount,
  probeSummary,
  publicAccount,
  rankAccounts,
} from '../lib/accounts.js'

test('normalizes and deduplicates account ids from keys', () => {
  const account = normalizeAccount({ label: '  工作账号 ', apiKey: ' sk-1234567890 ', consoleCookie: 'a=b', enabled: false }, 2)
  assert.equal(account.id, accountIdForKey('sk-1234567890'))
  assert.equal(account.label, '工作账号')
  assert.equal(account.apiKey, 'sk-1234567890')
  assert.equal(account.enabled, false)
  assert.equal(account.consoleCookie, 'a=b')
})

test('explicit accounts win over the legacy single-account fields', () => {
  const legacy = effectiveAccounts({ apiKey: 'sk-legacy' })
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0].id, 'legacy')

  const accounts = effectiveAccounts({
    apiKey: 'sk-legacy',
    accounts: [{ label: 'A', apiKey: 'sk-a' }, { label: 'B', apiKey: 'sk-b' }],
  })
  assert.deepEqual(accounts.map((account) => account.label), ['A', 'B'])
  assert.equal(accounts[0].id, accountIdForKey('sk-a'))
})

test('UI projection masks the key and the console account id', () => {
  const account = normalizeAccount({
    label: '工作账号',
    apiKey: 'sk-1234567890',
    accountId: '1234567890123456789',
    consoleCookie: 'Token=secret-cookie',
    consoleToken: 'eyJsecret-token-value',
  }, 0)
  const visible = publicAccount(account, (value) => String(value).length <= 8 ? '••••' : `${String(value).slice(0, 4)}••••${String(value).slice(-4)}`)
  assert.equal(visible.apiKeyMasked, 'sk-1••••7890')
  assert.equal(visible.accountId, '1234••••6789')
  assert.equal(visible.hasConsoleCookie, true)
  assert.equal(visible.hasConsoleSession, true)
  assert.equal(Object.hasOwn(visible, 'apiKey'), false)
  assert.equal(Object.hasOwn(visible, 'consoleCookie'), false)
  assert.equal(Object.hasOwn(visible, 'consoleToken'), false)
})

test('classifies retryable and terminal failures', () => {
  const rate = failureFromStatus(429, 'slow down', 2_000, 1_000)
  assert.equal(rate.outcome, 'rate-limited')
  assert.equal(rate.retryable, true)
  assert.equal(rate.retryAtMs, 3_000)

  const credential = failureFromStatus(401, 'bad key')
  assert.equal(credential.outcome, 'credential-rejected')
  assert.equal(credential.retryable, true)

  const badRequest = failureFromStatus(400, 'bad body')
  assert.equal(badRequest.outcome, 'failed')
  assert.equal(badRequest.retryable, false)
  const requestOnly = rankAccounts({
    accounts: [normalizeAccount({ id: 'x', apiKey: 'sk-x' })],
    probes: { x: { outcome: 'failed', atMs: Date.now(), message: 'bad body' } },
    now: Date.now(),
  })
  assert.equal(requestOnly[0].excludedBy, undefined)

  const server = failureFromStatus(502, 'gateway')
  assert.equal(server.outcome, 'unavailable')
  assert.equal(server.retryAtMs > Date.now(), true)
})

test('ranks usable accounts before cooling ones and honours exclusions', () => {
  const accounts = [
    normalizeAccount({ id: 'a', label: 'A', apiKey: 'sk-a' }),
    normalizeAccount({ id: 'b', label: 'B', apiKey: 'sk-b' }),
    normalizeAccount({ id: 'c', label: 'C', apiKey: 'sk-c' }),
  ]
  const now = Date.now()
  const probes = {
    a: { outcome: 'rate-limited', atMs: now, retryAtMs: now + ACCOUNT_COOLDOWN_MS },
    b: { outcome: 'ok', atMs: now },
    // c is untested, so it is a candidate too.
  }
  const ranked = rankAccounts({ accounts, probes, now, activeAccountId: 'b' })
  assert.equal(ranked[0].account.id, 'b')
  assert.equal(ranked[1].account.id, 'c')
  assert.equal(ranked[2].account.id, 'a')
  assert.equal(ranked[2].excludedBy, 'rate-limited')
  assert.equal(pickAccount({ accounts, probes, now }).id, 'b')
  assert.equal(pickAccount({ accounts, probes, now, excludedIds: new Set(['b']) }).id, 'c')
})

test('manual mode only uses the selected account and never fails over', () => {
  const accounts = [
    normalizeAccount({ id: 'a', label: 'A', apiKey: 'sk-a' }),
    normalizeAccount({ id: 'b', label: 'B', apiKey: 'sk-b' }),
  ]
  assert.equal(pickAccount({ accounts, activeAccountId: 'b', poolEnabled: false }).id, 'b')
  assert.equal(pickAccount({ accounts, activeAccountId: 'b', poolEnabled: false, excludedIds: new Set(['b']) }), undefined)
})

test('expiring credits rank before a larger non-expiring balance', () => {
  const accounts = [
    normalizeAccount({ id: 'rich', label: 'Rich', apiKey: 'sk-rich' }),
    normalizeAccount({ id: 'soon', label: 'Soon', apiKey: 'sk-soon' }),
  ]
  const now = Date.now()
  const quotas = {
    rich: { credits: [{ balance: 50_000, expireTime: new Date(now + 30 * 24 * 60 * 60_000).toISOString() }] },
    soon: { credits: [{ balance: 1, expireTime: new Date(now + 24 * 60 * 60_000).toISOString() }] },
  }
  assert.equal(pickAccount({ accounts, quotas, now }).id, 'soon')
})

test('quota/check-in state without a probe outcome does not exclude an account', () => {
  const accounts = [
    normalizeAccount({ id: 'a', label: 'A', apiKey: 'sk-a' }),
    normalizeAccount({ id: 'b', label: 'B', apiKey: 'sk-b' }),
  ]
  const probes = {
    a: { lastQuotaError: '用户未登录!', lastCheckinError: '用户未登录!', lastQuotaAt: Date.now() },
    b: { lastQuotaError: '用户未登录!', lastCheckinError: '用户未登录!', lastQuotaAt: Date.now() },
  }
  const ranked = rankAccounts({ accounts, probes, now: Date.now() })
  assert.equal(ranked.every((row) => row.excludedBy === undefined), true)
  assert.equal(pickAccount({ accounts, probes, now: Date.now() }).id, 'a')
})

test('success clears a previous cooldown and exposes a readable summary', () => {
  const now = Date.now()
  const previous = { outcome: 'rate-limited', atMs: now, retryAtMs: now + 60_000, message: 'wait' }
  const merged = mergeProbe(previous, { outcome: 'ok', atMs: now + 1 })
  assert.equal(merged.outcome, 'ok')
  assert.equal('retryAtMs' in merged, false)
  assert.equal(probeSummary(merged).label, '可用')
  assert.equal(probeSummary(undefined).label, '未测试')
})

/**
 * Multiple SCNet accounts, and which one should pay for the next request.
 *
 * SCNet has no account-list API for the desktop client: the client can only
 * expose the account it is currently signed in to. The pool therefore stores
 * one API key (and optionally one console session) per account. The first
 * account is migrated from the old single-account config so existing installs
 * keep working without a re-login.
 *
 * This module is deliberately pure. It does not read files, call the network,
 * or know about DSH; the adapter and the settings host inject its decisions.
 */

import { createHash } from 'node:crypto'

export const ACCOUNT_COOLDOWN_MS = 30 * 60_000
export const TRANSPORT_COOLDOWN_MS = 60_000

const CONTROL_CHARS = /[\x00-\x1f\x7f]/

function text(value, max = 4096) {
  return String(value ?? '').trim().slice(0, max)
}

function accountHash(apiKey) {
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 12)
}

/** A stable id derived from the key avoids duplicate rows after a re-import. */
export function accountIdForKey(apiKey) {
  const key = text(apiKey)
  return key === '' ? '' : `acct_${accountHash(key)}`
}

/**
 * Normalize one account.
 *
 * `id` is stable and is what runtime probes are keyed by. An account without a
 * key is kept only when it has an explicit id, so a disabled placeholder can
 * survive a round trip without becoming a callable account.
 */
export function normalizeAccount(raw = {}, index = 0) {
  const apiKey = text(raw.apiKey, 16_384)
  const label = text(raw.label, 60).replace(CONTROL_CHARS, '') || `SCNet 账号 ${index + 1}`
  const id = text(raw.id, 80) || accountIdForKey(apiKey) || `acct_local_${index + 1}`
  return {
    id,
    label,
    apiKey,
    consoleCookie: text(raw.consoleCookie, 16_384),
    consoleToken: text(raw.consoleToken, 8_192),
    accountId: text(raw.accountId, 120),
    enabled: raw.enabled !== false,
  }
}

/** One account synthesized from the pre-pool config fields. */
export function legacyAccount(config = {}) {
  const apiKey = text(config.apiKey, 16_384)
  if (apiKey === '') return undefined
  return normalizeAccount({
    id: 'legacy',
    label: '本机账号',
    apiKey,
    consoleCookie: config.consoleCookie,
    consoleToken: config.consoleToken,
    accountId: config.accountId,
    enabled: true,
  })
}

/**
 * The accounts the rest of the plugin sees.
 *
 * Explicit accounts win. Only when the array is empty do the old top-level
 * fields become one implicit account. This is the migration boundary: the old
 * fields stay untouched until the user adds/imports the first explicit account.
 */
export function effectiveAccounts(config = {}) {
  const rows = Array.isArray(config.accounts) ? config.accounts : []
  const accounts = rows
    .map((account, index) => normalizeAccount(account, index))
    .filter((account) => account.apiKey !== '' || account.id !== '')
  if (accounts.length > 0) return accounts
  const legacy = legacyAccount(config)
  return legacy ? [legacy] : []
}

export function accountById(config, id) {
  return effectiveAccounts(config).find((account) => account.id === id)
}

export function enabledAccounts(config) {
  return effectiveAccounts(config).filter((account) => account.enabled && account.apiKey !== '')
}

/** A UI-safe projection. Secrets never leave the host. */
export function publicAccount(account, mask = maskAccountKey) {
  return {
    id: account.id,
    label: account.label,
    apiKeyMasked: mask(account.apiKey),
    hasApiKey: account.apiKey !== '',
    accountId: mask(account.accountId),
    hasConsoleCookie: account.consoleCookie !== '',
    hasConsoleSession: account.consoleCookie !== '' && account.consoleToken !== '',
    enabled: account.enabled !== false,
  }
}

export function maskAccountKey(value) {
  const key = String(value ?? '')
  if (key === '') return ''
  if (key.length <= 8) return '••••'
  return `${key.slice(0, 4)}••••${key.slice(-4)}`
}

/** The next account after a removed/disabled one. */
export function nextActiveAccountId(config, removedId) {
  const accounts = effectiveAccounts(config).filter((account) => account.enabled && account.id !== removedId)
  return accounts[0]?.id ?? ''
}

/**
 * Classify one failed attempt.
 *
 * These are the outcomes that must move the NEXT request to another account.
 * A 400 is deliberately not retried: the request body is the same for every
 * account, so walking the pool would only spend more failed requests. A stream
 * that dies after bytes have been emitted is also never retried by the adapter.
 */
export function failureFromStatus(status, message, retryAfterMs, now = Date.now()) {
  const detail = text(message, 600)
  if (status === 401 || status === 403) {
    return { outcome: 'credential-rejected', retryable: true, message: detail, status }
  }
  if (status === 402) {
    return { outcome: 'out-of-credit', retryable: true, message: detail, status }
  }
  if (status === 429) {
    return {
      outcome: 'rate-limited',
      retryable: true,
      message: detail,
      status,
      retryAtMs: now + Math.max(1_000, Number(retryAfterMs) || ACCOUNT_COOLDOWN_MS),
    }
  }
  if (status === 408 || status === 504 || status >= 500) {
    return {
      outcome: 'unavailable',
      retryable: true,
      message: detail,
      status,
      retryAtMs: now + ACCOUNT_COOLDOWN_MS,
    }
  }
  return {
    outcome: 'failed',
    retryable: false,
    message: detail,
    status: Number.isFinite(status) ? status : 0,
  }
}

export function failureFromTransport(message, now = Date.now()) {
  return {
    outcome: 'unavailable',
    retryable: true,
    message: text(message, 600),
    status: 0,
    retryAtMs: now + TRANSPORT_COOLDOWN_MS,
  }
}

/**
 * Whether an account can be billed right now.
 *
 * A credential rejection and exhausted quota are account-level facts that time
 * cannot repair. Rate limits and transient failures are temporary; when their
 * cooldown passes the account returns to the pool without another manual test.
 */
export function exclusionOf(probe, now = Date.now()) {
  if (probe === undefined || probe === null) return undefined
  if (typeof probe.outcome !== 'string' || probe.outcome === '') return undefined
  switch (probe.outcome) {
    case 'ok':
      return undefined
    case 'credential-rejected':
      return 'credential-rejected'
    case 'out-of-credit':
      return 'out-of-credit'
    case 'rate-limited':
    case 'unavailable':
      return Number(probe.retryAtMs) > now ? probe.outcome : undefined
    case 'failed':
      // A request-body error that was recorded by an older build is not an
      // account-level fault; do not keep a healthy account out of the pool.
      return undefined
    default:
      return 'unusable'
  }
}

export function mergeProbe(existing, update) {
  if (existing === undefined) return update
  if (update?.outcome === 'ok') {
    const { retryAtMs: _dropped, ...rest } = update
    return rest
  }
  if (update?.retryAtMs !== undefined) return update
  if (existing.retryAtMs !== undefined && existing.retryAtMs > Number(update?.atMs ?? 0)) {
    return { ...update, retryAtMs: existing.retryAtMs }
  }
  return update
}

function quotaStats(quota) {
  const credits = Array.isArray(quota?.credits) ? quota.credits : []
  let total = 0
  let expiringSoon = 0
  let nearestExpiryMs = Number.POSITIVE_INFINITY
  const soon = Date.now() + 3 * 24 * 60 * 60_000
  for (const credit of credits) {
    const balance = Number(credit?.balance) || 0
    if (balance <= 0) continue
    total += balance
    const expiry = Date.parse(String(credit?.expireTime ?? '').replace(' ', 'T'))
    if (Number.isFinite(expiry) && expiry > Date.now() && expiry <= soon) {
      expiringSoon += balance
      if (expiry < nearestExpiryMs) nearestExpiryMs = expiry
    }
  }
  return { total, expiringSoon, nearestExpiryMs }
}

/**
 * Rank every account best-first. Excluded rows stay in the result so the UI
 * can say why they are out; callers use the first row without `excludedBy`.
 */
export function rankAccounts({ accounts = [], probes = {}, quotas = {}, now = Date.now(), activeAccountId = '', poolEnabled = true } = {}) {
  const rows = []
  for (const account of accounts) {
    if (account.enabled === false || account.apiKey === '') continue
    const probe = probes[account.id]
    const excludedBy = exclusionOf(probe, now)
    const credit = quotaStats(quotas[account.id])
    rows.push({
      account,
      probe,
      quota: quotas[account.id],
      score: credit.total,
      expiringSoon: credit.expiringSoon,
      nearestExpiryMs: credit.nearestExpiryMs,
      excludedBy,
      active: account.id === activeAccountId,
    })
  }
  rows.sort((left, right) => {
    if (left.excludedBy !== right.excludedBy) return left.excludedBy === undefined ? -1 : 1
    if (left.excludedBy !== undefined) {
      const leftAt = Number(left.probe?.retryAtMs) || Number.POSITIVE_INFINITY
      const rightAt = Number(right.probe?.retryAtMs) || Number.POSITIVE_INFINITY
      if (leftAt !== rightAt) return leftAt - rightAt
    } else {
      const leftRisk = left.expiringSoon > 0
      const rightRisk = right.expiringSoon > 0
      if (leftRisk !== rightRisk) return leftRisk ? -1 : 1
      if (leftRisk && left.nearestExpiryMs !== right.nearestExpiryMs) {
        return left.nearestExpiryMs - right.nearestExpiryMs
      }
      if (leftRisk && left.expiringSoon !== right.expiringSoon) return right.expiringSoon - left.expiringSoon
      if (left.score !== right.score) return right.score - left.score
      if (left.active !== right.active) return left.active ? -1 : 1
    }
    return left.account.id < right.account.id ? -1 : left.account.id > right.account.id ? 1 : 0
  })
  return rows
}

/**
 * Pick one account. `excludedIds` is local to one request: an account already
 * tried in this request is not a candidate even if its stored probe is stale.
 */
export function pickAccount({ accounts = [], probes = {}, quotas = {}, excludedIds = new Set(), now = Date.now(), activeAccountId = '', poolEnabled = true } = {}) {
  if (!poolEnabled) {
    const active = accounts.find((account) => account.id === activeAccountId && account.enabled !== false && account.apiKey !== '')
      ?? accounts.find((account) => account.enabled !== false && account.apiKey !== '')
    return active && !excludedIds.has(active.id) ? active : undefined
  }
  return rankAccounts({ accounts, probes, quotas, now, activeAccountId, poolEnabled })
    .find((row) => row.excludedBy === undefined && !excludedIds.has(row.account.id))?.account
}

export function probeSummary(probe) {
  if (probe === undefined || probe === null || typeof probe.outcome !== 'string') {
    return { outcome: 'untested', label: '未测试' }
  }
  const labels = {
    ok: '可用',
    'rate-limited': '限流冷却',
    'out-of-credit': '额度用尽',
    'credential-rejected': '凭据失效',
    unavailable: '暂时不可用',
    failed: '失败',
    unusable: '不可用',
  }
  return {
    outcome: probe.outcome,
    label: labels[probe.outcome] ?? '不可用',
    message: probe.message ?? '',
    retryAtMs: probe.retryAtMs,
    atMs: probe.atMs,
  }
}

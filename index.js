/**
 * dsh-connect-scnet — SCNet provider plus daily 30M-token check-in.
 *
 * The provider half is a plain OpenAI-compatible adapter. The quota half reads
 * the console when it has a session and otherwise reads the installed SCNet
 * client, whose renderer stores expose the same claim and credit methods the
 * official UI calls. A console session cannot be refreshed — SCNet issues no
 * refresh token — so an expired cookie is re-read from the client's live
 * session instead of being reused, and a client-owned account falls back to
 * client data when the console refuses it.
 */

import fs from 'node:fs'
import path from 'node:path'

import Schema from '@deepseek-ai/schemastery'

import { ScnetAdapter } from './lib/adapter.js'
import { BrowserLoginSession, profileDirForAccount } from './lib/browser-login.js'
import { ScnetBridge, clientCliPath, findClientExe, readRuntime } from './lib/bridge.js'
import { ScnetConsole } from './lib/console.js'
import {
  accountById,
  accountIdForKey,
  effectiveAccounts,
  enabledAccounts,
  mergeProbe,
  nextActiveAccountId,
  normalizeAccount,
  pickAccount,
  probeSummary,
  publicAccount,
  rankAccounts,
} from './lib/accounts.js'
import {
  CONFIG_PATH,
  loadConfig,
  loadState,
  maskSecret,
  normalizeConfig,
  redactMessage,
  saveConfig,
  saveState,
  publicConfig,
  todayKey,
} from './lib/config.js'
import { json, readJsonBody, safeHandler } from './lib/http.js'
import { isClientAccount, isSessionError } from './lib/session.js'

const NS = 'dsh-connect-scnet'
const BASE_PATH = `/plugins/${NS}`
const QUOTA_CACHE_MS = 60_000
const CHECKIN_TICK_MS = 5 * 60_000
const STARTUP_DELAY_MS = 6_000
/** One client capture per this window is enough; a dead client must not relaunch in a loop. */
const RENEW_COOLDOWN_MS = 10 * 60_000

/**
 * The plugin schema gives the host a settings namespace. DSH's model picker
 * joins its configurable-provider directory with these namespaces; without a
 * schema the route stays dormant even while the adapter serves requests.
 * Secrets deliberately stay out of this schema — the card keeps them in the
 * user-only JSON file and never renders them through the generic form.
 */
export const Config = Schema.object({
  autoCheckin: Schema.boolean().default(true).volatile().description('每天自动领取 SCNet 客户端的免费 Token 额度'),
  checkinMode: Schema.union(['client', 'cookie', 'off']).default('client').description('签到通道：客户端 / 控制台 Cookie / 关闭'),
  checkinRetryMinutes: Schema.number().min(5).max(720).step(5).default(30).description('客户端签到失败后的重试间隔（分钟）'),
  autoLaunchClient: Schema.boolean().default(true).description('需要时自动启动 SCNet 客户端'),
  clientExe: Schema.string().default('').description('SCNet 客户端可执行文件路径，留空自动探测'),
  accountPool: Schema.boolean().default(true).description('在多个 SCNet 账号之间自动轮换'),
  preferredModel: Schema.string().default('SCNet-Max').description('卡片和提供方默认展示的模型'),
})

const processAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export const name = NS
export const inject = ['llm', 'webServer']

export function apply(ctx, config = {}) {
  let current = loadConfig()
  // A freshly installed plugin has no file yet; seed it with manifest config.
  if (!fs.existsSync(CONFIG_PATH)) {
    current = saveConfig({ ...current, ...(config !== null && typeof config === 'object' ? config : {}) })
  }
  let state = loadState()
  let bridge
  let bridgeKey = ''
  let browserLogin
  let quota
  let quotaAt = 0
  let disposed = false
  let timer
  let startupTimer
  const quotaCache = new Map()
  const renewals = new Map()
  const renewFailures = new Map()
  for (const [accountId, entry] of Object.entries(state.accountStates ?? {})) {
    if (entry?.lastQuota) quotaCache.set(accountId, { at: Number(entry.lastQuotaAt) || 0, quota: entry.lastQuota })
  }

  const accountList = () => effectiveAccounts(current)
  const selectedAccount = () => {
    const accounts = accountList()
    return accounts.find((account) => account.id === current.activeAccountId && account.enabled !== false)
      ?? accounts.find((account) => account.enabled)
      ?? accounts[0]
  }
  const chooseAccount = (excludedIds) => {
    if (!current.accountPool) {
      const active = selectedAccount()
      return active !== undefined && active.enabled !== false && active.apiKey !== '' && !excludedIds.has(active.id)
        ? active
        : undefined
    }
    return pickAccount({
      accounts: accountList(),
      probes: state.accountStates,
      quotas: Object.fromEntries(quotaCache),
      activeAccountId: current.activeAccountId,
      poolEnabled: true,
      excludedIds,
    })
  }
  const recordAttempt = (account, result) => {
    const previous = state.accountStates?.[account.id]
    const probe = mergeProbe(previous, { ...result, atMs: result.atMs ?? Date.now() })
    state = saveState({
      accountStates: { [account.id]: probe },
      lastAccountId: account.id,
    })
  }

  const adapter = new ScnetAdapter(() => current, { chooseAccount, recordAttempt })

  const getBridge = () => {
    const key = JSON.stringify({
      clientExe: current.clientExe,
      autoLaunchClient: current.autoLaunchClient,
    })
    if (bridge === undefined || bridgeKey !== key) {
      bridge?.close()
      bridge = new ScnetBridge(current, { autoLaunch: current.autoLaunchClient })
      bridgeKey = key
    }
    return bridge
  }

  const makeConsole = (session, account = selectedAccount()) => new ScnetConsole({
    ...current,
    accountId: account?.accountId || state.accountId,
    consoleCookie: session?.cookie ?? account?.consoleCookie ?? current.consoleCookie,
    consoleToken: session?.token ?? account?.consoleToken ?? current.consoleToken,
  })

  /**
   * The client owns one signed-in account. Say whether this row is it: an
   * explicit match is authoritative, and before any capture proved one, a
   * single enabled account is the only possible candidate.
   */
  const clientAccount = (account) => isClientAccount(account, {
    clientAccountId: state.clientAccountId,
    enabledCount: enabledAccounts(current).length,
  })

  /**
   * Re-read the console session from the running client. This is the only
   * renewal SCNet offers: there is no refresh token, so an expired cookie can
   * never be exchanged for a new one — a live client session is the source.
   * Returns false (never throws) so a caller can fall back to client data.
   */
  const renewConsoleSession = async (account, { reason = 'expired' } = {}) => {
    if (account === undefined || account === null) return false
    if (!clientAccount(account)) return false
    const running = renewals.get(account.id)
    if (running !== undefined) return running
    if (Date.now() - (renewFailures.get(account.id) ?? 0) < RENEW_COOLDOWN_MS) return false
    const task = (async () => {
      let session
      try {
        session = await getBridge().captureSession()
      } catch (error) {
        renewFailures.set(account.id, Date.now())
        state = saveState({
          lastSessionRenewAt: Date.now(),
          lastSessionRenewError: redactMessage(error instanceof Error ? error.message : String(error)),
        })
        return false
      }
      const probe = new ScnetConsole({ ...current, consoleCookie: session.cookie, consoleToken: session.token })
      const resolved = await probe.resolveAccountId().catch(() => '')
      if (account.accountId !== '' && resolved !== '' && resolved !== account.accountId) {
        renewFailures.set(account.id, Date.now())
        state = saveState({
          lastSessionRenewAt: Date.now(),
          lastSessionRenewError: '客户端当前登录的是另一个 SCNet 账号，未覆盖本账号会话',
        })
        return false
      }
      updateAccount(account.id, {
        consoleCookie: session.cookie,
        consoleToken: session.token,
        accountId: resolved || account.accountId,
      })
      clearAccountProbe(account.id)
      quotaCache.delete(account.id)
      renewFailures.delete(account.id)
      state = saveState({
        clientAccountId: account.id,
        lastSessionRenewAt: Date.now(),
        lastSessionRenewError: '',
        lastSessionSource: 'client',
      })
      ctx.logger?.info?.(`[${NS}] renewed the console session from the client (${reason})`)
      return true
    })()
    renewals.set(account.id, task)
    try {
      return await task
    } finally {
      renewals.delete(account.id)
    }
  }

  /**
   * Run one console call; on an authentication failure, renew once from the
   * client and retry with the fresh row. Non-auth failures pass through, so a
   * malformed request never costs a client launch.
   */
  const withConsoleRenewal = async (account, run) => {
    try {
      return await run(account)
    } catch (error) {
      if (!isSessionError(error)) throw error
      const renewed = await renewConsoleSession(account, { reason: 'auth' })
      if (!renewed) throw error
      return await run(accountById(current, account.id) ?? account)
    }
  }

  const rememberError = (error) => {
    const message = redactMessage(error instanceof Error ? error.message : String(error))
    state = saveState({ lastError: message })
    return message
  }

  const compactCredits = (credits) => (Array.isArray(credits) ? credits : [])
    .filter((credit) => credit && credit.resourceType === 'llmapi' && Number(credit.balance) !== 0)
    .map((credit) => ({
      resourceId: String(credit.resourceId ?? ''),
      balance: Number(credit.balance) || 0,
      unit: String(credit.unit ?? ''),
      expireTime: String(credit.expireTime ?? ''),
      createTime: String(credit.createTime ?? ''),
      status: String(credit.status ?? ''),
    }))
    .sort((left, right) => {
      if (left.resourceId === current.preferredModel) return -1
      if (right.resourceId === current.preferredModel) return 1
      return right.balance - left.balance
    })

  const dailyOf = (activities) => {
    const list = Array.isArray(activities) ? activities : []
    return list.find((activity) => activity.code === '8pL1aTrZ')
      ?? list.find((activity) => /3000|每日|Token/i.test(`${activity.name ?? ''} ${activity.goals ?? ''}`))
      ?? null
  }

  const quotaSnapshot = (raw, account) => {
    const credits = compactCredits(raw?.credits)
    const activities = Array.isArray(raw?.activities) ? raw.activities : []
    const daily = dailyOf(activities)
    const preferredCredit = credits
      .filter((credit) => credit.resourceId === current.preferredModel)
      .reduce((sum, credit) => sum + credit.balance, 0)
    return {
      checkedAt: raw?.checkedAt ?? Date.now(),
      accountId: maskSecret(account?.accountId || raw?.accountId || state.accountId || ''),
      accountLabel: account?.label || '',
      user: raw?.user ?? (account?.id === 'legacy' ? state.lastQuota?.user ?? null : null),
      credits,
      activities,
      daily,
      preferredModel: current.preferredModel,
      preferredModelBalance: preferredCredit,
      totalBalance: Number(raw?.totalBalance) || credits.reduce((sum, credit) => sum + credit.balance, 0),
    }
  }

  const rememberQuota = (account, snapshot) => {
    const at = Date.now()
    quotaCache.set(account.id, { at, quota: snapshot })
    const previous = state.accountStates?.[account.id] ?? {}
    state = saveState({
      accountStates: { [account.id]: { ...previous, lastQuota: snapshot, lastQuotaAt: at, lastQuotaError: '' } },
      lastQuota: snapshot,
      lastQuotaAt: at,
      lastError: '',
    })
  }

  const readConsoleQuota = async (account) => {
    const consoleApi = makeConsole(undefined, account)
    const activities = await consoleApi.listActivities()
    const accountId = account.accountId || await consoleApi.resolveAccountId().catch(() => '')
    if (accountId !== '' && accountId !== account.accountId) {
      updateAccount(account.id, { accountId })
    }
    const credits = accountId ? await consoleApi.freeCredits(accountId).catch(() => []) : []
    const codes = activities.map((activity) => activity.marketActivityId).filter(Boolean)
    const statuses = await consoleApi.claimStatus(codes).catch(() => new Map())
    return quotaSnapshot({
      user: null,
      credits,
      activities: activities.map((activity) => ({
        code: activity.marketActivityId,
        name: activity.activityName,
        goals: activity.activityGoals,
        eligible: activity.eligible,
        hasResource: activity.hasResource,
        claimed: statuses.get(activity.marketActivityId) === true,
      })),
    }, account)
  }

  const refreshAccountQuota = async (account, { force = false, allowClient = true } = {}) => {
    const cached = quotaCache.get(account.id)
    if (!force && cached !== undefined && Date.now() - cached.at < QUOTA_CACHE_MS) return cached.quota
    let failure
    if (account.consoleCookie !== '' && account.consoleToken !== '') {
      try {
        const snapshot = await withConsoleRenewal(account, (row) => readConsoleQuota(row))
        rememberQuota(account, snapshot)
        return snapshot
      } catch (error) {
        failure = error
      }
    }
    if (allowClient && clientAccount(account)) {
      // The client already holds a signed-in session, so a dead console cookie
      // costs an accurate reading rather than the whole panel.
      try {
        const snapshot = quotaSnapshot(await getBridge().quota({ allowLaunch: current.autoLaunchClient }), account)
        rememberQuota(account, snapshot)
        return snapshot
      } catch (error) {
        if (failure === undefined) failure = error
      }
    }
    const error = failure ?? new Error('该账号未配置控制台 Cookie + Token，无法读取额度')
    const message = redactMessage(error instanceof Error ? error.message : String(error))
    const previous = state.accountStates?.[account.id] ?? {}
    state = saveState({
      accountStates: { [account.id]: { ...previous, lastQuotaError: message } },
      lastError: message,
    })
    throw error
  }

  const refreshQuota = async ({ force = false } = {}) => {
    const account = selectedAccount()
    if (account === undefined) throw new Error('尚未配置 SCNet API Key')
    const snapshot = await refreshAccountQuota(account, { force })
    quota = snapshot
    quotaAt = Date.now()
    return snapshot
  }

  const refreshPoolQuotas = async ({ force = true } = {}) => {
    const results = []
    for (const account of enabledAccounts(current)) {
      try {
        const snapshot = await refreshAccountQuota(account, { force, allowClient: true })
        results.push({ id: account.id, ok: true, quota: snapshot })
      } catch (error) {
        results.push({ id: account.id, ok: false, error: redactMessage(error instanceof Error ? error.message : String(error)) })
      }
    }
    quota = selectedAccount() ? quotaCache.get(selectedAccount().id)?.quota ?? quota : quota
    quotaAt = Date.now()
    return results
  }

  const cookieCheckin = async (account = selectedAccount()) => {
    const consoleApi = makeConsole(undefined, account)
    const activities = await consoleApi.listActivities()
    const daily = dailyOf(activities.map((activity) => ({
      code: activity.marketActivityId,
      name: activity.activityName,
      goals: activity.activityGoals,
    })))
    if (daily === null) {
      return { ok: false, mode: 'cookie', accountId: account?.id, error: '未找到每日 Token 活动', results: [], daily: null }
    }
    const statuses = await consoleApi.claimStatus([daily.code])
    if (statuses.get(daily.code) === true) {
      return {
        ok: true,
        mode: 'cookie',
        accountId: account?.id,
        results: [{ ...daily, status: 'already' }],
        daily: { ...daily, claimed: true },
      }
    }
    try {
      await consoleApi.claimActivity(daily.code)
      return {
        ok: true,
        mode: 'cookie',
        accountId: account?.id,
        results: [{ ...daily, status: 'claimed' }],
        daily: { ...daily, claimed: true },
      }
    } catch (error) {
      const message = redactMessage(error instanceof Error ? error.message : String(error))
      return {
        ok: false,
        mode: 'cookie',
        accountId: account?.id,
        error: message,
        results: [{ ...daily, status: 'error', error: message }],
        daily: { ...daily, claimed: false },
      }
    }
  }

  const recordCheckin = (result, account = selectedAccount()) => {
    const claimed = result?.daily?.claimed === true
    const errorText = claimed ? '' : redactMessage(result?.error ?? '签到未完成')
    const previous = account ? state.accountStates?.[account.id] ?? {} : {}
    const entry = account
      ? {
          ...previous,
          lastCheckinAt: Date.now(),
          lastCheckinDay: claimed ? todayKey() : previous.lastCheckinDay,
          lastCheckinOk: claimed,
          lastCheckinResult: result,
          lastCheckinError: errorText,
        }
      : undefined
    state = saveState({
      ...(account ? { accountStates: { [account.id]: entry } } : {}),
      lastCheckinAt: Date.now(),
      lastCheckinDay: claimed ? todayKey() : state.lastCheckinDay,
      lastCheckinOk: claimed,
      lastCheckinResult: result,
      lastError: errorText,
    })
    return result
  }

  const clientCheckin = async ({ allowLaunch }) => {
    const result = await getBridge().checkin({ allowLaunch })
    return { ...result, ok: result?.daily?.claimed === true, mode: 'client' }
  }

  const checkinAccount = async (account) => {
    let cookieError
    if (account.consoleCookie !== '' && account.consoleToken !== '') {
      try {
        const result = await withConsoleRenewal(account, (row) => cookieCheckin(row))
        if (result?.ok === false && isSessionError(result.error)) {
          // The claim endpoint can answer 401 inside a 200 envelope; that never
          // throws, so it needs the same renewal as a bare 401.
          const renewed = await renewConsoleSession(account, { reason: 'checkin' })
          if (renewed) return await cookieCheckin(accountById(current, account.id) ?? account)
        }
        return result
      } catch (error) {
        cookieError = error
      }
    }
    if (current.checkinMode === 'client' && clientAccount(account)) {
      try {
        return await clientCheckin({ allowLaunch: current.autoLaunchClient })
      } catch (bridgeError) {
        if (cookieError === undefined) cookieError = bridgeError
      }
    }
    if (cookieError !== undefined) {
      const message = redactMessage(cookieError instanceof Error ? cookieError.message : String(cookieError))
      return { ok: false, mode: 'cookie', accountId: account.id, error: message, results: [], daily: null }
    }
    return {
      ok: false,
      mode: 'cookie',
      accountId: account.id,
      error: '该账号未配置控制台 Cookie + Token，且不是当前客户端账号',
      results: [],
      daily: null,
    }
  }

  const checkin = async () => {
    if (current.checkinMode === 'off') {
      return { ok: false, mode: 'off', error: '自动签到已关闭', results: [] }
    }
    const accounts = enabledAccounts(current)
    if (accounts.length === 0) {
      return { ok: false, mode: 'multi', error: '尚未配置 SCNet 账号', results: [] }
    }
    const rows = []
    for (const account of accounts) {
      try {
        const result = await checkinAccount(account)
        recordCheckin(result, account)
        rows.push({ ...result, accountId: account.id, label: account.label })
      } catch (error) {
        const message = redactMessage(error instanceof Error ? error.message : String(error))
        recordCheckin({ ok: false, mode: 'error', error: message, results: [], daily: null }, account)
        rows.push({ ok: false, mode: 'error', accountId: account.id, label: account.label, error: message, results: [], daily: null })
      }
      // Keep the console polite when several accounts share a session.
      await new Promise((resolve) => setTimeout(resolve, 350))
    }
    const claimed = rows.filter((row) => row.daily?.claimed === true).length
    const firstDaily = rows.find((row) => row.daily)?.daily ?? null
    const firstError = rows.find((row) => row.ok !== true)?.error ?? ''
    const summary = {
      ok: claimed > 0,
      mode: 'multi',
      claimed,
      total: rows.length,
      results: rows,
      daily: firstDaily,
      error: claimed > 0 ? '' : firstError,
    }
    state = saveState({
      lastCheckinResult: summary,
      lastCheckinOk: claimed > 0,
      lastError: summary.error,
    })
    void refreshPoolQuotas({ force: true }).catch(() => {})
    return summary
  }

  const persistAccounts = (accounts, extra = {}) => {
    current = saveConfig(normalizeConfig({
      ...current,
      ...extra,
      accounts,
      // Once accounts are explicit, keep one source of truth. Leaving the old
      // top-level fields behind would duplicate keys and let a stale key win
      // after a future migration.
      apiKey: '',
      consoleCookie: '',
      consoleToken: '',
    }))
    adapter.invalidateModels()
    bridge?.close()
    bridge = undefined
    bridgeKey = ''
    quota = undefined
    quotaAt = 0
    return current
  }

  const updateAccount = (id, patch) => {
    const accounts = accountList().map((account) => (account.id === id ? { ...account, ...patch, id: account.id } : account))
    persistAccounts(accounts)
    return accountById(current, id)
  }

  // Re-adding/importing a key or re-enabling an account is a deliberate retry:
  // drop the old account-level failure so a fixed key is not parked forever.
  const clearAccountProbe = (id, { clearQuota = false } = {}) => {
    const previous = state.accountStates?.[id]
    if (previous === undefined || previous === null || typeof previous !== 'object') return
    const { outcome, retryAtMs, message, status, atMs, code, source, ...rest } = previous
    if (clearQuota) {
      delete rest.lastQuota
      delete rest.lastQuotaAt
      delete rest.lastQuotaError
    }
    state = saveState({ accountStates: { [id]: rest }, lastError: '' })
  }

  const addAccount = (input = {}) => {
    const apiKey = String(input.apiKey ?? '').trim()
    if (apiKey === '') throw new Error('请填写 SCNet API Key')
    const accounts = accountList()
    const normalized = normalizeAccount({
      ...input,
      id: String(input.id ?? '').trim() || accountIdForKey(apiKey),
      label: String(input.label ?? '').trim() || `SCNet 账号 ${accounts.length + 1}`,
      apiKey,
    }, accounts.length)
    const existing = accounts.find((account) => account.id === normalized.id || account.apiKey === apiKey)
    let next
    const targetId = existing?.id ?? normalized.id
    if (existing !== undefined) {
      next = accounts.map((account) => (account.id === existing.id
        ? { ...account, ...normalized, id: existing.id }
        : account))
    } else {
      next = [...accounts, normalized]
    }
    const activeAccountId = current.activeAccountId || targetId
    clearAccountProbe(targetId, { clearQuota: true })
    quotaCache.delete(targetId)
    persistAccounts(next, { activeAccountId })
    return { account: publicAccount(accountById(current, targetId), maskSecret), config: publicConfig(current) }
  }

  const removeAccount = (id) => {
    const accounts = accountList().filter((account) => account.id !== id)
    const activeAccountId = current.activeAccountId === id ? nextActiveAccountId({ accounts }, id) : current.activeAccountId
    persistAccounts(accounts, { activeAccountId })
    quotaCache.delete(id)
    return publicConfig(current)
  }

  const toggleAccount = (id, enabled) => {
    const accounts = accountList().map((account) => (account.id === id ? { ...account, enabled: enabled !== false } : account))
    if (enabled !== false) clearAccountProbe(id)
    const activeAccountId = current.activeAccountId === id && enabled === false
      ? nextActiveAccountId({ accounts }, id)
      : current.activeAccountId
    persistAccounts(accounts, { activeAccountId })
    return publicConfig(current)
  }

  const selectAccount = (id) => {
    if (accountById(current, id) === undefined) throw new Error('账号不存在')
    persistAccounts(accountList(), { activeAccountId: id, accountPool: false })
    return publicConfig(current)
  }

  const resetAccount = (id) => {
    if (accountById(current, id) === undefined) throw new Error('账号不存在')
    clearAccountProbe(id)
    return publicConfig(current)
  }

  const webLoginStatus = () => browserLogin?.snapshot() ?? {
    status: 'idle',
    message: '',
    browser: '',
  }

  const browserProfileRoot = path.join(path.dirname(CONFIG_PATH), 'scnet-browser-profiles')

  // The profile is only a browser cache; cookies are saved in the account.
  // Moving it is convenient, never required for correctness.
  const moveProfileDir = (from, to) => {
    try {
      if (!from || !to || from === to || !fs.existsSync(from)) return
      if (fs.existsSync(to)) {
        fs.rmSync(from, { recursive: true, force: true })
        return
      }
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.renameSync(from, to)
    } catch {
      // Leave the pending profile in place; the next login will simply ask again.
    }
  }

  const startWebLogin = async (accountId = '') => {
    if (browserLogin?.isRunning()) return webLoginStatus()
    const targetId = String(accountId ?? '').trim()
    const target = targetId === '' ? undefined : accountById(current, targetId)
    if (targetId !== '' && target === undefined) throw new Error('账号不存在')
    const profileDir = target === undefined
      ? path.join(browserProfileRoot, `pending-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
      : profileDirForAccount(browserProfileRoot, target.id, target.label)
    let login
    const saveAccount = async (result) => {
      if (target !== undefined) {
        const latest = accountById(current, target.id)
        if (latest === undefined) throw new Error('账号已被删除')
        if (latest.accountId && result.accountId && latest.accountId !== result.accountId) {
          throw new Error('登录到了另一个 SCNet 账号，未覆盖原账号')
        }
        updateAccount(latest.id, {
          apiKey: result.key,
          accountId: result.accountId || latest.accountId,
          consoleCookie: result.cookie,
          consoleToken: result.token,
        })
        clearAccountProbe(latest.id, { clearQuota: true })
        quotaCache.delete(latest.id)
        login.successMessage = `已更新 ${latest.label} 的控制台会话`
        return
      }
      const added = addAccount({
        apiKey: result.key,
        label: result.label,
        accountId: result.accountId,
        consoleCookie: result.cookie,
        consoleToken: result.token,
      })
      login.savedAccountId = added.account?.id || ''
      login.successMessage = `已添加 ${added.account?.label ?? '账号'}`
    }
    login = new BrowserLoginSession({
      profileDir,
      config: current,
      accountId: target?.id ?? '',
      accountLabel: target?.label ?? '',
      saveAccount,
    })
    browserLogin = login
    const started = await login.start()
    void login.wait().then((result) => {
      if (!result.ok) return
      if (target === undefined) {
        const destination = profileDirForAccount(browserProfileRoot, login.savedAccountId || accountIdForKey(result.key))
        moveProfileDir(profileDir, destination)
      }
      void refreshPoolQuotas({ force: true }).catch(() => {})
    }).catch((error) => {
      login.fail(`网页登录失败：${redactMessage(error instanceof Error ? error.message : String(error))}`, true)
    })
    return started
  }

  const cancelWebLogin = () => browserLogin?.cancel() ?? webLoginStatus()

  const importKey = async () => {
    let session
    try {
      session = await getBridge().captureSession()
    } catch {
      session = undefined
    }
    const consoleApi = new ScnetConsole({
      ...current,
      consoleCookie: session?.cookie ?? current.consoleCookie,
      consoleToken: session?.token ?? current.consoleToken,
    })
    const imported = await consoleApi.importApiKey()
    const accounts = accountList()
    const existing = accounts.find((account) => account.apiKey === imported.apiKey)
    const account = normalizeAccount({
      id: existing?.id,
      label: existing?.label || imported.name || '本机账号',
      apiKey: imported.apiKey,
      consoleCookie: session?.cookie ?? existing?.consoleCookie ?? current.consoleCookie,
      consoleToken: session?.token ?? existing?.consoleToken ?? current.consoleToken,
      accountId: imported.accountId || existing?.accountId || state.accountId,
      enabled: true,
    }, accounts.length)
    const next = existing === undefined
      ? [...accounts, account]
      : accounts.map((row) => (row.id === existing.id ? { ...row, ...account, id: existing.id } : row))
    const targetId = existing?.id ?? account.id
    clearAccountProbe(targetId, { clearQuota: true })
    quotaCache.delete(targetId)
    persistAccounts(next, { activeAccountId: current.activeAccountId || existing?.id || account.id })
    state = saveState({
      accountId: imported.accountId || state.accountId,
      clientAccountId: existing?.id ?? account.id,
      lastSessionCookie: session?.cookie ?? state.lastSessionCookie,
      lastSessionToken: session?.token ?? state.lastSessionToken,
      lastError: '',
    })
    return {
      ok: true,
      source: imported.source,
      name: imported.name,
      accountId: existing?.id ?? account.id,
      apiKeyMasked: maskSecret(imported.apiKey),
      modelNames: imported.modelNames,
    }
  }

  const bootstrap = async () => {
    if (disposed) return
    if (enabledAccounts(current).length === 0) {
      try {
        await importKey()
      } catch (error) {
        rememberError(error)
      }
    }
    if (current.autoCheckin) {
      try {
        await maybeAutoCheckin('startup')
      } catch {
        // The error is already recorded; the timer retries later.
      }
    }
  }

  const maybeAutoCheckin = async (reason) => {
    if (disposed || !current.autoCheckin || current.checkinMode === 'off') return undefined
    const accounts = enabledAccounts(current)
    if (accounts.length === 0) return undefined
    const pending = accounts.filter((account) => {
      const entry = state.accountStates?.[account.id]
      return entry?.lastCheckinDay !== todayKey() || entry?.lastCheckinOk !== true
    })
    if (pending.length === 0) return undefined
    if (Date.now() - state.lastCheckinAt < current.checkinRetryMinutes * 60_000) return undefined
    try {
      ctx.logger?.info?.(`[${NS}] check-in (${reason}, ${pending.length} account${pending.length > 1 ? 's' : ''})`)
      return await checkin()
    } catch (error) {
      rememberError(error)
      return undefined
    }
  }

  const publicQuota = (snapshot) => (snapshot === null || snapshot === undefined
    ? null
    : { ...snapshot, accountId: maskSecret(snapshot.accountId) })

  const statusAccounts = () => {
    const activeAccountId = selectedAccount()?.id ?? ''
    const ranked = new Map(rankAccounts({
      accounts: accountList(),
      probes: state.accountStates,
      quotas: Object.fromEntries(quotaCache),
      activeAccountId,
      poolEnabled: current.accountPool,
    }).map((row) => [row.account.id, row]))
    return accountList().map((account) => {
      const row = ranked.get(account.id)
      const entry = state.accountStates?.[account.id] ?? {}
      const quotaError = String(entry.lastQuotaError ?? '')
      const checkinError = String(entry.lastCheckinError ?? '')
      const sessionExpired = account.consoleCookie !== ''
        && (isSessionError({ status: 0, message: quotaError }) || isSessionError({ status: 0, message: checkinError }))
      return {
        ...publicAccount(account, maskSecret),
        active: account.id === activeAccountId,
        clientAccount: account.id === state.clientAccountId,
        probe: probeSummary(row?.probe ?? entry),
        excludedBy: account.enabled === false ? 'disabled' : row?.excludedBy ?? '',
        quota: publicQuota(quotaCache.get(account.id)?.quota ?? entry.lastQuota ?? null),
        sessionExpired,
        sessionError: redactMessage(quotaError || checkinError),
        session: {
          renewable: clientAccount(account),
          renewedAt: Number(state.lastSessionRenewAt) || 0,
          renewError: redactMessage(state.lastSessionRenewError ?? ''),
        },
        checkin: {
          day: entry.lastCheckinDay ?? '',
          ok: entry.lastCheckinOk === true,
          at: entry.lastCheckinAt ?? 0,
          error: redactMessage(entry.lastCheckinError ?? ''),
        },
      }
    })
  }

  const status = async ({ refresh = false } = {}) => {
    const active = selectedAccount()
    let quotaResult = active
      ? quotaCache.get(active.id)?.quota
        ?? state.accountStates?.[active.id]?.lastQuota
        ?? (active.id === 'legacy' ? state.lastQuota : null)
      : null
    let quotaError = active
      ? state.accountStates?.[active.id]?.lastQuotaError ?? (active.id === 'legacy' ? state.lastError : '')
      : ''
    if (refresh) {
      await refreshPoolQuotas({ force: true })
      quotaResult = active ? quotaCache.get(active.id)?.quota ?? quotaResult : null
      quotaError = active ? state.accountStates?.[active.id]?.lastQuotaError ?? '' : ''
    } else if (quotaResult === null && active !== undefined) {
      refreshQuota().catch((error) => {
        if (!disposed) rememberError(error)
      })
    }
    const runtime = readRuntime()
    const runtimePid = Number(runtime?.pid)
    const clientRunning = Number.isInteger(runtimePid) && runtimePid > 0 && processAlive(runtimePid)
    const clientExe = findClientExe(current.clientExe)
    const accounts = statusAccounts()
    return {
      ok: true,
      configured: accounts.some((account) => account.hasApiKey),
      config: publicConfig(current),
      accounts,
      state: {
        lastCheckinDay: state.lastCheckinDay,
        lastCheckinAt: state.lastCheckinAt,
        lastCheckinOk: state.lastCheckinOk,
        lastCheckinResult: state.lastCheckinResult,
        lastError: redactMessage(state.lastError),
        lastSessionRenewAt: Number(state.lastSessionRenewAt) || 0,
        lastSessionRenewError: redactMessage(state.lastSessionRenewError ?? ''),
        today: todayKey(),
      },
      quota: publicQuota(quotaResult),
      quotaError: redactMessage(quotaError),
      client: {
        cli: clientCliPath(),
        cliExists: clientCliPath() !== '' && fs.existsSync(clientCliPath()),
        exe: clientExe,
        exeExists: clientExe !== '',
        running: clientRunning,
        pid: clientRunning ? runtimePid : null,
      },
      bridgeError: quotaError,
    }
  }

  const saveUserConfig = (body) => {
    const next = { ...current }
    for (const key of [
      'apiKey',
      'baseUrl',
      'models',
      'hiddenModels',
      'autoCheckin',
      'checkinMode',
      'checkinRetryMinutes',
      'autoLaunchClient',
      'clientExe',
      'consoleCookie',
      'consoleToken',
      'preferredModel',
      'contextWindow',
      'maxTokens',
      'accountPool',
      'activeAccountId',
    ]) {
      if (Object.prototype.hasOwnProperty.call(body, key)) next[key] = body[key]
    }
    if (body.clearApiKey === true) next.apiKey = ''
    if (body.clearConsoleCookie === true) next.consoleCookie = ''
    current = saveConfig(normalizeConfig(next))
    adapter.invalidateModels()
    bridge?.close()
    bridge = undefined
    bridgeKey = ''
    quota = undefined
    quotaAt = 0
    return publicConfig(current)
  }

  ctx.inject?.(['settings'], (settingsCtx) => {
    const settings = settingsCtx?.settings
    if (settings === undefined || typeof settings.configure !== 'function') return
    ctx.effect(() => settings.configure({ auto: false }, ctx.fiber))
  })

  ctx.effect(() => {
    const releaseAdapter = ctx.llm.registerAdapter(['scnet'], adapter)
    const releaseDirectory = ctx.llm.registerConfigurableProviders([{
      provider: 'scnet',
      displayName: 'SCNet 超算互联网',
      settingsNs: NS,
      settingsPath: [],
      declared: false,
      defaultBaseURL: current.baseUrl,
    }])
    ctx.llm.registerModelDiscovery(NS, async (request) => {
      const provider = typeof request?.provider === 'string' && request.provider !== '' ? request.provider : 'scnet'
      return adapter.listModels(provider)
    })
    return () => {
      releaseAdapter()
      releaseDirectory()
    }
  })

  ctx.effect(() => () => {
    disposed = true
    clearInterval(timer)
    clearTimeout(startupTimer)
    bridge?.close()
    browserLogin?.cancel()
  })

  const route = async (req, res) => {
    const remote = req.socket?.remoteAddress
    if (typeof remote === 'string' && remote !== '' && !/^(127\.|::1$|::ffff:127\.)/.test(remote)) {
      json(res, 403, { ok: false, error: 'SCNet 插件接口只允许本机访问' })
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const suffix = url.pathname.slice(BASE_PATH.length) || '/'
    if (req.method === 'GET' && suffix === '/status') {
      json(res, 200, await status({ refresh: url.searchParams.get('refresh') === '1' }))
      return
    }
    if (req.method === 'POST' && suffix === '/refresh') {
      const accounts = await refreshPoolQuotas({ force: true })
      json(res, 200, {
        ok: true,
        accounts: accounts.map((row) => ({ ...row, quota: publicQuota(row.quota) })),
        quota: publicQuota(quota ?? null),
      })
      return
    }
    if (req.method === 'GET' && suffix === '/models') {
      json(res, 200, { ok: true, models: await adapter.listModels('scnet'), configured: enabledAccounts(current).length > 0 })
      return
    }
    if (req.method === 'POST' && suffix === '/accounts') {
      const body = await readJsonBody(req)
      const action = String(body?.action ?? '')
      if (action === 'add') {
        json(res, 200, { ok: true, ...addAccount(body.account ?? body) })
        return
      }
      if (action === 'remove') {
        json(res, 200, { ok: true, config: removeAccount(String(body.id ?? '')) })
        return
      }
      if (action === 'select') {
        json(res, 200, { ok: true, config: selectAccount(String(body.id ?? '')) })
        return
      }
      if (action === 'toggle') {
        json(res, 200, { ok: true, config: toggleAccount(String(body.id ?? ''), body.enabled !== false) })
        return
      }
      if (action === 'reset') {
        json(res, 200, { ok: true, config: resetAccount(String(body.id ?? '')) })
        return
      }
      if (action === 'checkin') {
        json(res, 200, await checkin())
        return
      }
      json(res, 400, { ok: false, error: '未知的账号操作' })
      return
    }
    if (req.method === 'GET' && suffix === '/config') {
      json(res, 200, { ok: true, config: publicConfig(current) })
      return
    }
    if (req.method === 'POST' && suffix === '/config') {
      const body = await readJsonBody(req)
      json(res, 200, { ok: true, config: saveUserConfig(body) })
      return
    }
    if (req.method === 'GET' && suffix === '/browser-login') {
      json(res, 200, webLoginStatus())
      return
    }
    if (req.method === 'POST' && suffix === '/browser-login') {
      const body = await readJsonBody(req)
      json(res, 200, { ok: true, ...await startWebLogin(body.accountId) })
      return
    }
    if (req.method === 'POST' && suffix === '/browser-login/cancel') {
      json(res, 200, { ok: true, ...cancelWebLogin() })
      return
    }
    if (req.method === 'POST' && suffix === '/import-key') {
      json(res, 200, await importKey())
      return
    }
    if (req.method === 'POST' && suffix === '/checkin') {
      json(res, 200, await checkin())
      return
    }
    json(res, 404, { ok: false, error: 'not found' })
  }

  // `auth` is declared explicitly: DSH 0.3 defaults an undeclared route to
  // `"required"`, and a panel `fetch` that arrives without the Host credential
  // (not every carrier forwards it) is then answered 401, which made the card
  // look broken. The route already refuses anything but a loopback peer and
  // only exposes redacted account and quota facts, so `anonymous` matches the
  // reach the settings card has: the app around it stays behind the carrier's
  // own authentication.
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: BASE_PATH,
    handler: safeHandler(route),
    auth: 'anonymous',
  }))

  startupTimer = setTimeout(() => {
    bootstrap().catch(() => {})
  }, STARTUP_DELAY_MS)
  startupTimer.unref?.()
  timer = setInterval(() => {
    maybeAutoCheckin('timer').catch(() => {})
  }, CHECKIN_TICK_MS)
  timer.unref?.()
}

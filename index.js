/**
 * dsh-connect-scnet — SCNet provider plus daily 30M-token check-in.
 *
 * The provider half is a plain OpenAI-compatible adapter. The quota half
 * prefers the installed SCNet desktop client: the client already owns a
 * refreshed login, and its renderer stores expose the same claim and credit
 * methods the official UI calls. A console-cookie fallback keeps the feature
 * usable when the client is closed.
 */

import fs from 'node:fs'

import Schema from '@deepseek-ai/schemastery'

import { ScnetAdapter } from './lib/adapter.js'
import { ScnetBridge, clientCliPath, findClientExe, readRuntime } from './lib/bridge.js'
import { ScnetConsole } from './lib/console.js'
import {
  CONFIG_PATH,
  loadConfig,
  loadState,
  normalizeConfig,
  saveConfig,
  saveState,
  publicConfig,
  todayKey,
} from './lib/config.js'
import { json, readJsonBody, safeHandler } from './lib/http.js'

const NS = 'dsh-connect-scnet'
const BASE_PATH = `/plugins/${NS}`
const QUOTA_CACHE_MS = 60_000
const CHECKIN_TICK_MS = 5 * 60_000
const STARTUP_DELAY_MS = 6_000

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
  let quota
  let quotaAt = 0
  let disposed = false
  let timer
  let startupTimer

  const adapter = new ScnetAdapter(() => current)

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

  const makeConsole = (session) => new ScnetConsole({
    ...current,
    accountId: state.accountId,
    consoleCookie: session?.cookie ?? current.consoleCookie,
    consoleToken: session?.token ?? current.consoleToken,
  })

  const rememberError = (error) => {
    const message = error instanceof Error ? error.message : String(error)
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

  const quotaSnapshot = (raw) => {
    const credits = compactCredits(raw?.credits)
    const activities = Array.isArray(raw?.activities) ? raw.activities : []
    const daily = dailyOf(activities)
    const preferredCredit = credits
      .filter((credit) => credit.resourceId === current.preferredModel)
      .reduce((sum, credit) => sum + credit.balance, 0)
    return {
      checkedAt: raw?.checkedAt ?? Date.now(),
      user: raw?.user ?? state.lastQuota?.user ?? null,
      credits,
      activities,
      daily,
      preferredModel: current.preferredModel,
      preferredModelBalance: preferredCredit,
      totalBalance: Number(raw?.totalBalance) || credits.reduce((sum, credit) => sum + credit.balance, 0),
    }
  }

  const refreshQuota = async ({ force = false } = {}) => {
    if (!force && quota !== undefined && Date.now() - quotaAt < QUOTA_CACHE_MS) return quota
    try {
      const raw = await getBridge().quota({ allowLaunch: current.consoleCookie === '' })
      quota = quotaSnapshot(raw)
      quotaAt = Date.now()
      state = saveState({ lastQuota: quota, lastQuotaAt: quotaAt, lastError: '' })
      return quota
    } catch (bridgeError) {
      if (current.consoleCookie !== '') {
        try {
          const consoleApi = makeConsole()
          const activities = await consoleApi.listActivities()
          const accountId = state.accountId || await consoleApi.resolveAccountId().catch(() => '')
          if (accountId !== '' && accountId !== state.accountId) {
            state = saveState({ accountId })
          }
          const credits = accountId ? await consoleApi.freeCredits(accountId).catch(() => []) : []
          const codes = activities.map((activity) => activity.marketActivityId).filter(Boolean)
          const statuses = await consoleApi.claimStatus(codes).catch(() => new Map())
          quota = quotaSnapshot({
            user: state.lastQuota?.user ?? null,
            credits,
            activities: activities.map((activity) => ({
              code: activity.marketActivityId,
              name: activity.activityName,
              goals: activity.activityGoals,
              eligible: activity.eligible,
              hasResource: activity.hasResource,
              claimed: statuses.get(activity.marketActivityId) === true,
            })),
          })
          quotaAt = Date.now()
          state = saveState({ lastQuota: quota, lastQuotaAt: quotaAt, lastError: '' })
          return quota
        } catch (cookieError) {
          throw cookieError
        }
      }
      throw bridgeError
    }
  }

  const cookieCheckin = async () => {
    const consoleApi = makeConsole()
    const activities = await consoleApi.listActivities()
    const daily = dailyOf(activities.map((activity) => ({
      code: activity.marketActivityId,
      name: activity.activityName,
      goals: activity.activityGoals,
    })))
    if (daily === null) {
      return { ok: false, mode: 'cookie', error: '未找到每日 Token 活动', results: [], daily: null }
    }
    const statuses = await consoleApi.claimStatus([daily.code])
    if (statuses.get(daily.code) === true) {
      return {
        ok: true,
        mode: 'cookie',
        results: [{ ...daily, status: 'already' }],
        daily: { ...daily, claimed: true },
      }
    }
    try {
      await consoleApi.claimActivity(daily.code)
      return {
        ok: true,
        mode: 'cookie',
        results: [{ ...daily, status: 'claimed' }],
        daily: { ...daily, claimed: true },
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        mode: 'cookie',
        error: message,
        results: [{ ...daily, status: 'error', error: message }],
        daily: { ...daily, claimed: false },
      }
    }
  }

  const recordCheckin = (result) => {
    const claimed = result?.daily?.claimed === true
    state = saveState({
      lastCheckinAt: Date.now(),
      lastCheckinDay: claimed ? todayKey() : state.lastCheckinDay,
      lastCheckinOk: claimed,
      lastCheckinResult: result,
      lastError: claimed ? '' : (result?.error ?? '签到未完成'),
    })
    return result
  }

  const clientCheckin = async ({ allowLaunch }) => {
    const result = await getBridge().checkin({ allowLaunch })
    return { ...result, ok: result?.daily?.claimed === true, mode: 'client' }
  }

  const checkin = async () => {
    if (current.checkinMode === 'off') {
      return { ok: false, mode: 'off', error: '自动签到已关闭' }
    }
    if (current.checkinMode === 'client') {
      let result
      try {
        // If a console session exists, do not pay the desktop-client startup
        // cost just to discover that the daily activity was already claimed.
        result = await clientCheckin({ allowLaunch: current.consoleCookie === '' })
      } catch (bridgeError) {
        if (current.consoleCookie === '') {
          rememberError(bridgeError)
          throw bridgeError
        }
        try {
          result = await cookieCheckin()
        } catch (cookieError) {
          const message = cookieError instanceof Error ? cookieError.message : String(cookieError)
          result = { ok: false, mode: 'cookie', error: message, results: [], daily: null }
        }
        if (result.ok !== true && current.autoLaunchClient) {
          try {
            result = await clientCheckin({ allowLaunch: true })
          } catch (launchError) {
            rememberError(launchError)
          }
        }
      }
      recordCheckin(result)
      void refreshQuota({ force: true }).catch(() => {})
      return result
    }
    const result = recordCheckin(await cookieCheckin())
    void refreshQuota({ force: true }).catch(() => {})
    return result
  }

  const importKey = async () => {
    let session
    try {
      session = await getBridge().captureSession()
    } catch {
      session = undefined
    }
    const consoleApi = makeConsole(session)
    const imported = await consoleApi.importApiKey()
    current = saveConfig({ ...current, apiKey: imported.apiKey })
    adapter.invalidateModels()
    state = saveState({
      accountId: imported.accountId || state.accountId,
      lastSessionCookie: session?.cookie ?? state.lastSessionCookie,
      lastSessionToken: session?.token ?? state.lastSessionToken,
      lastError: '',
    })
    // Persist a captured console session so a later client-closed check-in can
    // still use the cookie fallback without another CDP round trip.
    if (session?.cookie) {
      current = saveConfig({ ...current, consoleCookie: session.cookie, consoleToken: session.token })
    }
    quota = undefined
    quotaAt = 0
    return {
      ok: true,
      source: imported.source,
      name: imported.name,
      apiKeyMasked: `${imported.apiKey.slice(0, 4)}••••${imported.apiKey.slice(-4)}`,
      modelNames: imported.modelNames,
    }
  }

  const bootstrap = async () => {
    if (disposed) return
    if (current.apiKey === '') {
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
    if (state.lastCheckinDay === todayKey() && state.lastCheckinOk) return undefined
    if (Date.now() - state.lastCheckinAt < current.checkinRetryMinutes * 60_000) return undefined
    try {
      ctx.logger?.info?.(`[${NS}] check-in (${reason})`)
      return await checkin()
    } catch (error) {
      rememberError(error)
      return undefined
    }
  }

  const status = async ({ refresh = false } = {}) => {
    let quotaResult = quota ?? state.lastQuota ?? null
    let quotaError = state.lastError
    if (refresh) {
      try {
        quotaResult = await refreshQuota({ force: true })
        quotaError = ''
      } catch (error) {
        quotaError = error instanceof Error ? error.message : String(error)
      }
    } else if (quotaResult === null) {
      refreshQuota().catch((error) => {
        if (!disposed) rememberError(error)
      })
    }
    const runtime = readRuntime()
    const runtimePid = Number(runtime?.pid)
    const clientRunning = Number.isInteger(runtimePid) && runtimePid > 0 && processAlive(runtimePid)
    const clientExe = findClientExe(current.clientExe)
    return {
      ok: true,
      configured: current.apiKey !== '',
      config: publicConfig(current),
      state: {
        lastCheckinDay: state.lastCheckinDay,
        lastCheckinAt: state.lastCheckinAt,
        lastCheckinOk: state.lastCheckinOk,
        lastCheckinResult: state.lastCheckinResult,
        lastError: state.lastError,
        today: todayKey(),
      },
      quota: quotaResult,
      quotaError,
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
      json(res, 200, { ok: true, quota: await refreshQuota({ force: true }) })
      return
    }
    if (req.method === 'GET' && suffix === '/models') {
      json(res, 200, { ok: true, models: await adapter.listModels('scnet'), configured: current.apiKey !== '' })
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

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: BASE_PATH,
    handler: safeHandler(route),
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

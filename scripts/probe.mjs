#!/usr/bin/env node
/**
 * Live diagnostics for dsh-connect-scnet.
 *
 *   node scripts/probe.mjs            # adapter + bridge + console
 *   node scripts/probe.mjs adapter    # only the OpenAI adapter
 *   node scripts/probe.mjs bridge     # only the desktop-client bridge
 *   node scripts/probe.mjs console    # only the console API
 *
 * The bridge probe never claims the daily activity; it only asks the client
 * what is available. Set SCNET_API_KEY to override the key read from DSH.
 */

import { ScnetAdapter } from '../lib/adapter.js'
import { ScnetBridge, findClientExe } from '../lib/bridge.js'
import { ScnetConsole } from '../lib/console.js'
import { loadConfig } from '../lib/config.js'

const which = process.argv[2] ?? 'all'
const config = loadConfig()
if (process.env.SCNET_API_KEY) config.apiKey = process.env.SCNET_API_KEY

let failures = 0

function ok(label, value) {
  console.log(`[ok] ${label}`, value === undefined ? '' : value)
}

function fail(label, error) {
  failures++
  console.error(`[fail] ${label}:`, error instanceof Error ? error.message : error)
}

async function probeAdapter() {
  if (config.apiKey === '') {
    console.log('[skip] adapter: no API key configured')
    return
  }
  const adapter = new ScnetAdapter(() => config)
  try {
    const models = await adapter.listModels('scnet')
    ok('adapter models', models.length)
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'scnet',
      model: config.preferredModel || 'SCNet-Max',
      messages: [{ role: 'user', content: [{ type: 'text', text: '只回复：ok' }] }],
      maxTokens: 16,
    })) chunks.push(chunk)
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    const finish = chunks.at(-1)
    ok('adapter stream', `${chunks.length} chunks, text=${JSON.stringify(text)}, finish=${finish?.type}`)
  } catch (error) {
    fail('adapter', error)
  }
}

async function probeBridge() {
  const exe = findClientExe(config.clientExe)
  if (exe === '') {
    console.log('[skip] bridge: SCNet client executable not found')
    return
  }
  const bridge = new ScnetBridge(config, { autoLaunch: config.autoLaunchClient })
  try {
    const quota = await bridge.quota()
    ok('bridge quota', `${quota.credits?.length ?? 0} credits, ${quota.user?.fullName || quota.user?.userName || 'unknown user'}`)
    const preview = await bridge.checkin({ claim: false })
    const daily = preview.daily
    ok('bridge check-in preview', daily ? `${daily.code} claimed=${daily.claimed}` : 'no daily activity')
    const session = await bridge.captureSession()
    ok('bridge session capture', `${session.cookie.split(';').length} cookie parts`)
  } catch (error) {
    fail('bridge', error)
  } finally {
    bridge.close()
  }
}

async function probeConsole() {
  const bridge = new ScnetBridge(config, { autoLaunch: config.autoLaunchClient })
  try {
    const session = await bridge.captureSession()
    const client = new ScnetConsole({ ...config, consoleCookie: session.cookie, consoleToken: session.token })
    const activities = await client.listActivities()
    ok('console activities', activities.length)
    const daily = activities.find((activity) => activity.marketActivityId === '8pL1aTrZ')
    if (daily) {
      const statuses = await client.claimStatus([daily.marketActivityId])
      ok('console daily status', `claimed=${statuses.get(daily.marketActivityId) === true}`)
    }
    const imported = await client.importApiKey()
    ok('console key import', `${imported.apiKey.slice(0, 4)}…${imported.apiKey.slice(-4)} (${imported.name})`)
  } catch (error) {
    fail('console', error)
  } finally {
    bridge.close()
  }
}

if (which === 'all' || which === 'adapter') await probeAdapter()
if (which === 'all' || which === 'bridge') await probeBridge()
if (which === 'all' || which === 'console') await probeConsole()

if (failures > 0) process.exitCode = 1

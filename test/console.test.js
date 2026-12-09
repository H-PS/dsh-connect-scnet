import assert from 'node:assert/strict'
import test from 'node:test'

import { ScnetConsole, ScnetConsoleError } from '../lib/console.js'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

test('claimStatus maps per-activity status', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({
    activityStatusList: [
      { activityCode: '8pL1aTrZ', status: 20 },
      { activityCode: 'wfdR9TsM', status: 0 },
    ],
  })
  try {
    const client = new ScnetConsole({ consoleCookie: 'jsessionid=x; Token=y', consoleToken: 'eyJ.test' })
    const statuses = await client.claimStatus(['8pL1aTrZ', 'wfdR9TsM'])
    assert.equal(statuses.get('8pL1aTrZ'), true)
    assert.equal(statuses.get('wfdR9TsM'), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('claimActivity treats code 1004 as already claimed', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ code: '1004', msg: '该活动今日已领取' })
  try {
    const client = new ScnetConsole({ consoleCookie: 'jsessionid=x; Token=y', consoleToken: 'eyJ.test' })
    assert.deepEqual(await client.claimActivity('8pL1aTrZ'), { alreadyClaimed: true })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('console requests fail clearly without a session', async () => {
  const client = new ScnetConsole({ consoleCookie: '', consoleToken: 'eyJ.test' })
  await assert.rejects(() => client.listActivities(), (error) => {
    assert.equal(error instanceof ScnetConsoleError, true)
    assert.equal(error.code, 'SESSION_MISSING')
    return true
  })
})

test('cookie-only requests omit the Token header', async () => {
  const originalFetch = globalThis.fetch
  let headers
  globalThis.fetch = async (_url, init) => {
    headers = init.headers
    return jsonResponse({ records: [] })
  }
  try {
    const client = new ScnetConsole({ consoleCookie: 'jsessionid=x; TGC=y', cookieOnly: true })
    await client.listActivities()
    assert.equal(Object.hasOwn(headers, 'Token'), false)
    assert.equal(headers.Cookie, 'jsessionid=x; TGC=y')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('resolveAccountId falls back to the API-key list', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ records: [{ accountId: '1234567890123456789' }] })
  try {
    const client = new ScnetConsole({ consoleCookie: 'jsessionid=x; Token=y', consoleToken: 'eyJ.test' })
    assert.equal(await client.resolveAccountId(), '1234567890123456789')
  } finally {
    globalThis.fetch = originalFetch
  }
})

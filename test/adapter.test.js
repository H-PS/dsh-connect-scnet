import assert from 'node:assert/strict'
import test from 'node:test'

import { ScnetAdapter } from '../lib/adapter.js'

const CONFIG = {
  apiKey: 'sk-test',
  baseUrl: 'https://api.example.test/v1',
  models: [],
  hiddenModels: [],
  preferredModel: 'SCNet-Max',
  contextWindow: 1_048_576,
  maxTokens: 4096,
}

function sseResponse(events) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

test('adapter advertises the preferred catalog and resolves model metadata', async () => {
  const adapter = new ScnetAdapter(() => ({ ...CONFIG, models: ['SCNet-Max', 'GLM-5.4'] }))
  const models = await adapter.listModels('scnet')
  assert.deepEqual(models.map((model) => model.id), ['SCNet-Max', 'GLM-5.4'])
  assert.equal(models[0].description.includes('3000 万'), true)
  const resolved = await adapter.resolveModel('scnet', 'SCNet-Max')
  assert.equal(resolved.context.contextWindow >= 1_048_576, true)
})

test('prepareCall binds resolveModel and stream', async () => {
  const adapter = new ScnetAdapter(() => CONFIG)
  const prepared = await adapter.prepareCall('scnet', 'SCNet-Max')
  assert.equal(prepared.model.id, 'SCNet-Max')
  assert.equal(typeof prepared.stream, 'function')
})

test('stream translates reasoning, text, usage and finish', async () => {
  const adapter = new ScnetAdapter(() => CONFIG)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => sseResponse([
    { choices: [{ delta: { reasoning_content: '想' }, finish_reason: null }] },
    { choices: [{ delta: { content: '你好' }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 4 } } },
  ])
  try {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'scnet',
      model: 'SCNet-Max',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)
    assert.equal(chunks[0].type, 'block-start')
    assert.equal(chunks[0].blockType, 'reasoning')
    assert.ok(chunks.some((chunk) => chunk.type === 'reasoning-delta' && chunk.text === '想'))
    assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === '你好'))
    const usage = chunks.find((chunk) => chunk.type === 'usage')
    assert.deepEqual(usage.usage, { inputTokens: 6, outputTokens: 2, cacheReadTokens: 4, reasoningTokens: 0, totalTokens: 12 })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('stream assembles fragmented tool calls', async () => {
  const adapter = new ScnetAdapter(() => CONFIG)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => sseResponse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"北京"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } },
  ])
  try {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'scnet',
      model: 'SCNet-Max',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'weather?' }] }],
      tools: [{ name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: {} } }],
    })) chunks.push(chunk)
    const end = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
    assert.equal(end.block.id, 'call_1')
    assert.equal(end.block.name, 'get_weather')
    assert.equal(end.block.arguments, '{"city":"北京"}')
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('stream rotates to the next account on a retryable failure', async () => {
  const config = {
    ...CONFIG,
    apiKey: '',
    accounts: [
      { id: 'a', label: 'A', apiKey: 'sk-a', enabled: true },
      { id: 'b', label: 'B', apiKey: 'sk-b', enabled: true },
    ],
  }
  const attempts = []
  const adapter = new ScnetAdapter(() => config, {
    chooseAccount(excluded) {
      return config.accounts.find((account) => !excluded.has(account.id))
    },
    recordAttempt(account, result) {
      attempts.push(`${account.id}:${result.outcome}`)
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const key = init.headers.Authorization.slice('Bearer '.length)
    if (key === 'sk-a') return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } })
    return sseResponse([
      { choices: [{ delta: { content: '备用账号' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])
  }
  try {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'scnet',
      model: 'SCNet-Max',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)
    assert.equal(attempts[0], 'a:rate-limited')
    assert.equal(attempts[1], 'b:ok')
    assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === '备用账号'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('stream does not rotate on a request-body error', async () => {
  const config = {
    ...CONFIG,
    apiKey: '',
    accounts: [
      { id: 'a', label: 'A', apiKey: 'sk-a', enabled: true },
      { id: 'b', label: 'B', apiKey: 'sk-b', enabled: true },
    ],
  }
  let calls = 0
  const attempts = []
  const adapter = new ScnetAdapter(() => config, {
    chooseAccount(excluded) {
      return config.accounts.find((account) => !excluded.has(account.id))
    },
    recordAttempt(account, result) {
      attempts.push(`${account.id}:${result.outcome}`)
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    return new Response('bad request', { status: 400 })
  }
  try {
    await assert.rejects(async () => {
      for await (const _chunk of adapter.stream({
        provider: 'scnet',
        model: 'SCNet-Max',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* consume */ }
    }, /HTTP 400|请求/)
    assert.equal(calls, 1)
    // A 400 is a request-body problem, not an account-health event.
    assert.deepEqual(attempts, [])
  } finally {
    globalThis.fetch = originalFetch
  }
})

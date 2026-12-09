/**
 * OpenAI-compatible adapter for the SCNet model API.
 *
 * SCNet speaks the OpenAI chat-completions dialect with one extra habit: a
 * `reasoning_content` delta carries DeepSeek-style thinking, and usage arrives
 * in a final choices-empty chunk. The adapter translates both into the
 * provider-neutral chunk protocol DSH expects.
 */

import { DEFAULT_BASE_URL } from './config.js'
import { effectiveAccounts, failureFromStatus, failureFromTransport, pickAccount } from './accounts.js'

const MODEL_CACHE_TTL_MS = 10 * 60_000
const REQUEST_TIMEOUT_MS = 10 * 60_000

const LARGE_CONTEXT_MODELS = new Set([
  'GLM-5.4',
  'GLM-5.3',
  'DeepSeek-V4.1-Flash-1017',
  'DeepSeek-V4.1-Flash',
  'DeepSeek-V4-Pro-0813',
  'DeepSeek-V4-Flash-0731',
  'Qwen4-Max',
  'Qwen3.8-Max',
  'Qwen3.7-Max',
  'Kimi-K3',
  'Kimi-K3.1-Pro',
  'Kimi-K3.1-Pro-Highspeed',
  'Kimi-K2.7-Code',
  'MiniMax-M4',
  'MiniMax-M3',
  'SCNet-Max',
])

const FALLBACK_MODELS = [
  'SCNet-Max',
  'GLM-5.4',
  'GLM-5.3',
  'DeepSeek-V4.1-Flash-1017',
  'DeepSeek-V4.1-Flash',
  'DeepSeek-V4-Pro-0813',
  'Qwen4-Max',
  'Qwen3.8-Max',
  'Qwen3.7-Max',
  'Kimi-K3.1-Pro',
  'Kimi-K3.1-Pro-Highspeed',
  'Kimi-K3',
  'MiniMax-M4',
  'MiniMax-M3',
]

export class ScnetAdapterError extends Error {
  constructor(message, failure) {
    super(message)
    this.name = 'ScnetAdapterError'
    this.failure = failure
  }
}

function failureMessage(status, body) {
  const payload = safeJson(body)
  const message = payload?.error?.message ?? payload?.message ?? payload?.msg
  if (typeof message === 'string' && message.trim() !== '') return message.trim()
  return `SCNet HTTP ${status}`
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function failureFor(status, body) {
  const message = failureMessage(status, body)
  if (status === 401 || status === 403) {
    return { message, code: 'INVALID_CREDENTIAL', status }
  }
  if (status === 402) {
    return { message, code: 'QUOTA', status }
  }
  if (status === 429) {
    return { message, code: 'RATE_LIMIT', status }
  }
  if (status === 408 || status === 504) {
    return { message, code: 'TIMEOUT', status }
  }
  if (status >= 500) {
    return { message, code: 'SERVER', status }
  }
  if (status === 400 && /context|token|length/i.test(message)) {
    return { message, code: 'CONTEXT_WINDOW_EXCEEDED', status }
  }
  return { message, code: status >= 100 && status <= 599 ? `HTTP_${status}` : 'UNKNOWN', status }
}

function throwHttpError(status, body) {
  const failure = failureFor(status, body)
  throw new ScnetAdapterError(failure.message, failure)
}

function retryAfterMs(headers) {
  const value = headers?.get?.('retry-after')
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined
}

function textOf(blocks) {
  let text = ''
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

function imagePlaceholder(image) {
  const attachment = image?.attachment ?? {}
  const name = attachment.displayName || attachment.name || attachment.id || 'image'
  const location = attachment.path || attachment.savedPath || attachment.filePath
  return location ? `[图片：${name}（${location}）]` : `[图片：${name}]`
}

function userContent(blocks) {
  const parts = []
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'image') parts.push(imagePlaceholder(block))
    else if (block?.type === 'file') {
      const attachment = block.attachment ?? {}
      const name = attachment.displayName || attachment.name || attachment.id || 'file'
      const location = attachment.path || attachment.savedPath || attachment.filePath
      parts.push(location ? `[文件：${name}（${location}）]` : `[文件：${name}]`)
    }
  }
  return parts.join('\n')
}

function toOpenAiMessages(options) {
  const messages = []
  const systemParts = []
  if (typeof options.system === 'string' && options.system.trim() !== '') systemParts.push(options.system)

  for (const message of options.messages ?? []) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOf(message.content)
      if (text.trim() !== '') systemParts.push(text)
      continue
    }
    if (message.role === 'user') {
      const content = userContent(message.content)
      messages.push({ role: 'user', content: content === '' ? '[空消息]' : content })
      continue
    }
    if (message.role === 'tool') {
      const content = textOf(message.content)
      messages.push({
        role: 'tool',
        tool_call_id: message.toolCallId ?? message.source?.callId ?? '',
        content: content === '' ? '[工具执行完成]' : content,
      })
      continue
    }
    if (message.role === 'assistant') {
      const text = textOf(message.content)
      const toolCalls = (message.content ?? [])
        .filter((block) => block?.type === 'tool-call')
        .map((block) => ({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: block.arguments ?? '' },
        }))
      const converted = { role: 'assistant', content: text === '' ? null : text }
      if (toolCalls.length > 0) converted.tool_calls = toolCalls
      if (converted.content === null && toolCalls.length === 0) continue
      messages.push(converted)
    }
  }

  if (systemParts.length > 0) messages.unshift({ role: 'system', content: systemParts.join('\n\n') })
  return messages
}

function toOpenAiTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }))
}

function usageOf(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const prompt = Number(raw.prompt_tokens) || 0
  const cached = Number(raw.prompt_tokens_details?.cached_tokens) || 0
  const output = Number(raw.completion_tokens) || 0
  const reasoning = Number(raw.completion_tokens_details?.reasoning_tokens) || 0
  const usage = {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: output,
    cacheReadTokens: cached,
    reasoningTokens: reasoning,
  }
  const total = Number(raw.total_tokens)
  if (Number.isFinite(total) && total > 0) usage.totalTokens = total
  return usage
}

function finishReasonOf(reason, hasToolCalls) {
  if (hasToolCalls) return { kind: 'tool-calls' }
  if (reason === 'length' || reason === 'max_tokens') return { kind: 'max-tokens' }
  if (reason === 'tool_calls' || reason === 'function_call') return { kind: 'tool-calls' }
  if (reason === 'content_filter') return { kind: 'stop' }
  return { kind: 'stop' }
}

export class ScnetAdapter {
  constructor(getConfig, options = {}) {
    this.getConfig = getConfig
    this.chooseAccount = typeof options.chooseAccount === 'function' ? options.chooseAccount : undefined
    this.recordAttempt = typeof options.recordAttempt === 'function' ? options.recordAttempt : undefined
    this.catalog = []
    this.catalogAt = 0
    this.inflight = undefined
  }

  accounts() {
    return effectiveAccounts(this.getConfig())
  }

  hasCredential() {
    return this.accounts().some((account) => account.apiKey !== '')
  }

  accountFor(excludedIds = new Set()) {
    if (this.chooseAccount !== undefined) return this.chooseAccount(excludedIds)
    const config = this.getConfig()
    return pickAccount({
      accounts: this.accounts(),
      excludedIds,
      activeAccountId: config.activeAccountId,
      poolEnabled: config.accountPool !== false,
    })
  }

  remember(account, result) {
    // A plain request-body error (400/422/...) is not an account fault. Keep it
    // in the thrown error for the caller, but never park a healthy account.
    if (result?.outcome !== 'ok' && result?.retryable !== true) return
    try {
      this.recordAttempt?.(account, result)
    } catch {
      // A settings write must never turn a model response into a failure.
    }
  }

  providerInfo(provider) {
    return { id: provider, name: 'SCNet 超算互联网' }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  invalidateModels() {
    this.catalog = []
    this.catalogAt = 0
  }

  async listModels(provider) {
    const config = this.getConfig()
    if (Array.isArray(config.models) && config.models.length > 0) {
      return this.decorate(provider, config.models)
    }
    if (this.catalog.length > 0 && Date.now() - this.catalogAt < MODEL_CACHE_TTL_MS) {
      return this.decorate(provider, this.catalog)
    }
    if (!this.hasCredential()) return this.decorate(provider, FALLBACK_MODELS)
    if (this.inflight === undefined) {
      this.inflight = this.fetchCatalog(config).finally(() => {
        this.inflight = undefined
      })
    }
    try {
      const models = await this.inflight
      this.catalog = models
      this.catalogAt = Date.now()
      return this.decorate(provider, models)
    } catch {
      return this.decorate(provider, FALLBACK_MODELS)
    }
  }

  async fetchCatalog(config) {
    const account = this.accountFor()
    if (account === undefined) return FALLBACK_MODELS
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const response = await fetch(`${config.baseUrl || DEFAULT_BASE_URL}/models`, {
        headers: { 'Authorization': `Bearer ${account.apiKey}`, 'Accept': 'application/json' },
        signal: controller.signal,
      })
      const body = await response.text()
      if (!response.ok) return FALLBACK_MODELS
      const payload = safeJson(body)
      const ids = (payload?.data ?? [])
        .map((entry) => entry?.id)
        .filter((id) => typeof id === 'string' && id !== '')
      return ids.length > 0 ? ids : FALLBACK_MODELS
    } finally {
      clearTimeout(timer)
    }
  }

  decorate(provider, ids) {
    const config = this.getConfig()
    const hidden = new Set(config.hiddenModels ?? [])
    const seen = new Set()
    const result = []
    for (const id of ids) {
      if (seen.has(id) || hidden.has(id)) continue
      seen.add(id)
      result.push({
        provider,
        id,
        name: id,
        description: id === 'SCNet-Max' ? 'SCNet-Max，使用每日签到领取的 3000 万免费 Tokens' : undefined,
        inputModalities: ['text'],
      })
    }
    return result
  }

  async resolveModel(provider, model) {
    const config = this.getConfig()
    const contextWindow = LARGE_CONTEXT_MODELS.has(model) ? Math.max(config.contextWindow, 1_048_576) : config.contextWindow
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow },
      defaultMaxTokens: config.maxTokens,
    }
  }

  async *stream(options) {
    const config = this.getConfig()
    if (!this.hasCredential()) {
      throw new ScnetAdapterError('尚未配置 SCNet API Key', {
        message: '尚未配置 SCNet API Key，请打开 DSH 设置 → SCNet 获取或粘贴',
        code: 'MISSING_CREDENTIAL',
      })
    }

    const url = `${config.baseUrl || DEFAULT_BASE_URL}/chat/completions`
    const tools = toOpenAiTools(options.tools)
    const body = {
      model: options.model,
      messages: toOpenAiMessages(options),
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: options.maxTokens ?? config.maxTokens,
    }
    if (tools !== undefined) {
      body.tools = tools
      body.tool_choice = 'auto'
    }
    if (typeof options.temperature === 'number') body.temperature = options.temperature
    if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
    if (typeof options.reasoningEffort === 'string' && options.reasoningEffort !== '') {
      body.reasoning_effort = options.reasoningEffort
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    const onAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => {
      clearTimeout(timeout)
      options.signal?.removeEventListener('abort', onAbort)
    }

    const tried = new Set()
    let response
    let failure
    let attempts = 0
    try {
      for (;;) {
        const account = this.accountFor(tried)
        if (account === undefined) break
        attempts += 1
        let candidate
        try {
          candidate = await fetch(url, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${account.apiKey}`,
              'Content-Type': 'application/json',
              'Accept': 'text/event-stream',
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          })
        } catch (error) {
          if (options.signal?.aborted) throw error
          failure = failureFromTransport(`SCNet 网络错误：${error?.message ?? error}`)
          this.remember(account, failure)
          tried.add(account.id)
          continue
        }

        if (candidate.ok) {
          response = candidate
          this.remember(account, { outcome: 'ok', atMs: Date.now(), source: 'live-request' })
          break
        }

        const text = await candidate.text().catch(() => '')
        const classified = failureFromStatus(
          candidate.status,
          failureFor(candidate.status, text).message,
          retryAfterMs(candidate.headers),
        )
        failure = { ...classified, code: failureFor(candidate.status, text).code, status: candidate.status }
        this.remember(account, failure)
        if (!classified.retryable) {
          cleanup()
          throw new ScnetAdapterError(failure.message, failure)
        }
        tried.add(account.id)
      }

      if (response === undefined) {
        if (attempts === 0) {
          throw new ScnetAdapterError('所有 SCNet 账号都不可用', {
            message: '所有 SCNet 账号都不可用，请到 DSH 设置 → SCNet 检查账号或签到',
            code: 'NO_ACCOUNT',
          })
        }
        throw new ScnetAdapterError(
          `${failure?.message ?? 'SCNet 请求失败'}${attempts > 1 ? `（已尝试 ${attempts} 个账号）` : ''}`,
          { ...failure, code: failure?.code ?? 'ALL_ACCOUNTS_FAILED' },
        )
      }

      const contentType = response.headers.get('content-type') ?? ''
      if (!contentType.includes('text/event-stream')) {
        try {
          const text = await response.text()
          const payload = safeJson(text)
          if (payload?.choices?.[0]?.message) {
            yield* this.nonStreamingResponse(payload)
            return
          }
          throw new ScnetAdapterError('SCNet 返回了无法识别的响应', {
            message: 'SCNet 返回了无法识别的响应',
            code: 'INVALID_RESPONSE',
          })
        } finally {
          cleanup()
        }
      }

      try {
        yield* this.streamingResponse(response, options.signal)
      } finally {
        cleanup()
      }
    } finally {
      cleanup()
    }
  }

  async *streamingResponse(response, signal) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let nextIndex = 0
    let reasoningIndex = -1
    let textIndex = -1
    let usage
    let rawFinish
    let reasoningBuffer = ''
    let textBuffer = ''
    const toolBlocks = new Map()
    let toolCallCount = 0

    const start = function (type) {
      const index = nextIndex++
      return { chunk: { type: 'block-start', index, blockType: type }, index }
    }

    try {
      while (true) {
        if (signal?.aborted) break
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const rawLine of lines) {
          const line = rawLine.replace(/\r$/, '')
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (data === '' || data === '[DONE]') continue
          const payload = safeJson(data)
          if (!payload) continue
          if (payload.usage) usage = usageOf(payload.usage)
          const choice = payload.choices?.[0]
          if (!choice) continue
          const delta = choice.delta ?? {}

          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
            if (reasoningIndex < 0) {
              if (textIndex >= 0) {
                yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuffer } }
                textIndex = -1
              }
              const opened = start('reasoning')
              reasoningIndex = opened.index
              reasoningBuffer = ''
              yield opened.chunk
            }
            reasoningBuffer += delta.reasoning_content
            yield { type: 'reasoning-delta', index: reasoningIndex, text: delta.reasoning_content }
          }

          if (typeof delta.content === 'string' && delta.content !== '') {
            if (textIndex < 0) {
              if (reasoningIndex >= 0) {
                yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningBuffer } }
                reasoningIndex = -1
              }
              const opened = start('text')
              textIndex = opened.index
              textBuffer = ''
              yield opened.chunk
            }
            textBuffer += delta.content
            yield { type: 'text-delta', index: textIndex, text: delta.content }
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              const toolIndex = Number.isInteger(call.index) ? call.index : 0
              let block = toolBlocks.get(toolIndex)
              if (block === undefined) {
                if (textIndex >= 0) {
                  yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuffer } }
                  textIndex = -1
                }
                if (reasoningIndex >= 0) {
                  yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningBuffer } }
                  reasoningIndex = -1
                }
                const opened = start('tool-call')
                block = {
                  index: opened.index,
                  id: '',
                  name: '',
                  arguments: '',
                  started: false,
                }
                toolBlocks.set(toolIndex, block)
                toolCallCount++
                yield opened.chunk
              }
              if (typeof call.id === 'string' && call.id !== '') block.id = call.id
              if (typeof call.function?.name === 'string' && call.function.name !== '') block.name = call.function.name
              const argumentsDelta = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
              block.arguments += argumentsDelta
              if (!block.started) {
                block.started = true
                if (block.id === '') block.id = `call_${Date.now()}_${toolIndex}`
                yield {
                  type: 'tool-call-delta',
                  index: block.index,
                  id: block.id,
                  name: block.name,
                  argumentsDelta,
                }
              } else if (argumentsDelta !== '') {
                yield {
                  type: 'tool-call-delta',
                  index: block.index,
                  id: block.id,
                  argumentsDelta,
                }
              }
            }
          }

          if (typeof choice.finish_reason === 'string') rawFinish = choice.finish_reason
        }
      }
    } finally {
      reader.releaseLock()
    }

    if (textIndex >= 0) {
      yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuffer } }
    }
    if (reasoningIndex >= 0) {
      yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningBuffer } }
    }
    for (const block of toolBlocks.values()) {
      if (!block.started) continue
      yield {
        type: 'block-end',
        index: block.index,
        block: { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments },
      }
    }
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: finishReasonOf(rawFinish, toolCallCount > 0) }
  }

  async *nonStreamingResponse(payload) {
    const message = payload.choices?.[0]?.message ?? {}
    let index = 0
    if (typeof message.reasoning_content === 'string' && message.reasoning_content !== '') {
      yield { type: 'block-start', index, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index, text: message.reasoning_content }
      yield { type: 'block-end', index, block: { type: 'reasoning', text: message.reasoning_content } }
      index++
    }
    if (typeof message.content === 'string' && message.content !== '') {
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: message.content }
      yield { type: 'block-end', index, block: { type: 'text', text: message.content } }
      index++
    }
    for (const call of message.tool_calls ?? []) {
      const id = call.id || `call_${Date.now()}_${index}`
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id, name: call.function?.name ?? '', argumentsDelta: call.function?.arguments ?? '' }
      yield {
        type: 'block-end',
        index,
        block: { type: 'tool-call', id, name: call.function?.name ?? '', arguments: call.function?.arguments ?? '' },
      }
      index++
    }
    const usage = usageOf(payload.usage)
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: finishReasonOf(payload.choices?.[0]?.finish_reason, (message.tool_calls ?? []).length > 0) }
  }
}

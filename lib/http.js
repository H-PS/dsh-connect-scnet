/** Minimal JSON router for the plugin's settings card. */

import { redactMessage } from './config.js'

const MAX_BODY_BYTES = 256 * 1024

export function json(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body))
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(payload)
}

export async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  const parsed = JSON.parse(text)
  return parsed !== null && typeof parsed === 'object' ? parsed : {}
}

/** Wrap a route so a thrown error still becomes a JSON response. */
export function safeHandler(handler) {
  return async function nodeHandler(req, res) {
    try {
      await handler(req, res)
    } catch (error) {
      if (res.headersSent) {
        res.destroy()
        return
      }
      const message = redactMessage(error instanceof Error ? error.message : String(error))
      json(res, message === 'request body is too large' ? 413 : 500, { ok: false, error: message })
    }
  }
}

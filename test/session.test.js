import assert from 'node:assert/strict'
import test from 'node:test'

import { isClientAccount, isSessionError } from '../lib/session.js'

test('a console 401 or a login message counts as a session failure', () => {
  assert.equal(isSessionError({ status: 401, message: 'nope' }), true)
  assert.equal(isSessionError({ code: '401', message: 'x' }), true)
  assert.equal(isSessionError({ code: 'SESSION_MISSING', message: '缺少会话' }), true)
  assert.equal(isSessionError({ code: 'SESSION_CAPTURE_FAILED', message: '没有捕获到' }), true)
  assert.equal(isSessionError({ status: 200, message: '用户未登录!' }), true)
  assert.equal(isSessionError('登录已失效，请重新登录'), true)
})

test('a request-level failure never spends a client capture', () => {
  assert.equal(isSessionError({ status: 400, message: '请求参数错误' }), false)
  assert.equal(isSessionError({ status: 402, message: '额度不足' }), false)
  assert.equal(isSessionError({ status: 500, message: 'SCNet 控制台 HTTP 500' }), false)
  assert.equal(isSessionError(null), false)
  assert.equal(isSessionError(''), false)
})

test('only the client-owned account is renewable', () => {
  assert.equal(isClientAccount({ id: 'legacy' }), true)
  assert.equal(isClientAccount({ id: 'acct_a' }, { clientAccountId: 'acct_a', enabledCount: 3 }), true)
  assert.equal(isClientAccount({ id: 'acct_b' }, { clientAccountId: 'acct_a', enabledCount: 3 }), false)
  // Before a capture proved the match, a lone account is the only candidate.
  assert.equal(isClientAccount({ id: 'acct_a' }, { clientAccountId: '', enabledCount: 1 }), true)
  assert.equal(isClientAccount({ id: 'acct_a' }, { clientAccountId: '', enabledCount: 2 }), false)
  assert.equal(isClientAccount(undefined), false)
})
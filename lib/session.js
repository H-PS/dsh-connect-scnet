/**
 * Console-session renewal policy.
 *
 * SCNet has no refresh-token endpoint. A console session is a cookie plus a
 * `Token` header, and the only holder of a fresh pair is the desktop client —
 * its renderer makes the same `/acx` calls and its Electron network stack adds
 * the cookies. "Renewal" therefore means re-reading that live session, never
 * minting one from an expired value: a dead cookie stays dead.
 */

const SESSION_TEXT = /未登录|登录.*(?:失效|过期)|\b401\b|SESSION|UNAUTHORI[ZS]ED|not logged in/i

/**
 * Whether a console failure is about authentication rather than the request.
 * Only these failures are worth a client capture: a 400 or a bad body must not
 * spend a client launch.
 */
export function isSessionError(error) {
  if (error === null || error === undefined) return false
  if (typeof error === 'string') return SESSION_TEXT.test(error)
  if (Number(error.status) === 401) return true
  const code = String(error.code ?? '')
  if (code === '401' || code === 'SESSION_MISSING' || code === 'SESSION_CAPTURE_FAILED') return true
  return SESSION_TEXT.test(`${error.message ?? ''} ${code}`)
}

/**
 * Whether the desktop client is this account's own session source. The client
 * holds one signed-in account, so only that account can be renewed without a
 * browser login. `clientAccountId` records the match once a capture proved it;
 * before that, a single enabled account is the only candidate.
 */
export function isClientAccount(account, { clientAccountId = '', enabledCount = 0 } = {}) {
  if (account === null || account === undefined) return false
  if (account.id === 'legacy') return true
  if (clientAccountId !== '') return clientAccountId === account.id
  return enabledCount === 1
}
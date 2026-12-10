import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { profileDirForAccount, profileKeyForAccount } from '../lib/browser-login.js'

test('web login profiles are isolated per account', () => {
  const root = path.join('C:', 'profiles')
  assert.equal(profileDirForAccount(root, 'legacy'), path.join(root, 'legacy'))
  assert.notEqual(
    profileDirForAccount(root, 'acct_a'),
    profileDirForAccount(root, 'acct_b'),
  )
})

test('profile keys cannot escape the profile root', () => {
  const key = profileKeyForAccount('acct/../../outside')
  assert.equal(key.includes('/'), false)
  assert.equal(key.includes('\\'), false)
  assert.equal(key.includes('..'), false)
})

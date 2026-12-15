import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('manifest declares the DSH runtimes this bundle supports', () => {
  // `engines.dsh` is what the Host reads before mounting the bundle: without
  // it the plugin manager can only guess, and a mismatch is reported after the
  // fact instead of before installation.
  assert.equal(manifest.engines.dsh, '^0.2.2-rc.5 || ^0.3.0-rc.1')
})

test('client injection names only packages the 0.3 client still ships', () => {
  const inject = manifest.dsh.client.inject
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-slots'))
  // Removed with the settings → built-in plugins section, and the 0.3 client
  // no longer ships it; the card contributes through `plugins.bundle.config`
  // / `plugins.row.config` instead.
  assert.ok(!inject.includes('@deepseek-ai/dsh-client-ui-settings-plugins'))
})
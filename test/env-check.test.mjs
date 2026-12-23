import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { envConfigError, forbiddenEnvNames } from '../lib/env-check.mjs'

const configPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config.json')

test('rejects names that are not ordinary variable names', () => {
  const names = ['BASH_FUNC_env%%', 'BASH_FUNC_env()', 'FOO%%', 'a-b', '1X', '']
  assert.deepEqual(forbiddenEnvNames(names), names)
})

test('rejects names starting with BASH', () => {
  const names = ['BASH_ENV', 'BASHOPTS', 'BASH_XTRACEFD', 'BASH_COMPAT', 'BASH']
  assert.deepEqual(forbiddenEnvNames(names), names)
})

test('rejects the listed names', () => {
  const names = ['ENV', 'SHELLOPTS', 'PS4', 'POSIXLY_CORRECT', 'CDPATH', 'GLOBIGNORE', 'IFS']
  assert.deepEqual(forbiddenEnvNames(names), names)
})

test('accepts ordinary names, comparing case-sensitively', () => {
  const names = ['HOME', 'TERM', 'LANG', 'bash_env', 'Env', 'MY_BASH', 'ENVIRONMENT', '__CF_USER_TEXT_ENCODING']
  assert.deepEqual(forbiddenEnvNames(names), [])
})

test('the current config.json has no forbidden names', () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  assert.equal(envConfigError(config), undefined)
})

test('error message for env only', () => {
  assert.equal(
    envConfigError({ env: ['HOME', 'BASH_ENV', 'SHELLOPTS'], claudeEnv: ['ANTHROPIC_MODEL'] }),
    'config.json env cannot have BASH_ENV, SHELLOPTS: they change how bash runs outside the sandbox',
  )
})

test('error message for claudeEnv only', () => {
  assert.equal(
    envConfigError({ env: ['HOME'], claudeEnv: ['PS4'] }),
    'config.json claudeEnv cannot have PS4: they change how bash runs outside the sandbox',
  )
})

test('error message for both', () => {
  assert.equal(
    envConfigError({ env: ['BASH_ENV'], claudeEnv: ['PS4'] }),
    'config.json env cannot have BASH_ENV; claudeEnv cannot have PS4: they change how bash runs outside the sandbox',
  )
})

test('missing lists are fine', () => {
  assert.equal(envConfigError({}), undefined)
})

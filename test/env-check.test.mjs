import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { forbiddenEnvNames } from '../lib/env-check.mjs'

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
  for (const key of ['env', 'claudeEnv']) assert.deepEqual(forbiddenEnvNames(config[key] ?? []), [], key)
})

test('rejects the names the dynamic loader reads on Linux', () => {
  const names = ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'GLIBC_TUNABLES']
  assert.deepEqual(forbiddenEnvNames([...names, 'LDFLAGS'], 'linux'), names)
  assert.deepEqual(forbiddenEnvNames(names, 'darwin'), [])
})

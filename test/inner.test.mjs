import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const innerSh = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'inner.sh')

// Run inner.sh with only the given environment, as the launcher's outer bash would.
const runInner = (env, ...args) => spawnSync('/bin/bash', [innerSh, ...args], { env, encoding: 'utf8' })

test('sets PATH from SBX_PATH and unsets SBX_PATH', () => {
  const sbxPath = '/nonexistent/sbx/bin:/usr/bin:/bin'
  const r = runInner({ PATH: '/usr/bin:/bin', SBX_PATH: sbxPath }, '/bin/sh', '-c', 'printf "%s\\n%s" "$PATH" "${SBX_PATH-unset}"')
  assert.equal(r.stderr, '')
  assert.equal(r.status, 0)
  assert.equal(r.stdout, `${sbxPath}\nunset`)
})

test('finds the command with SBX_PATH', () => {
  // `sh` is found only through SBX_PATH, not the outer PATH.
  const r = runInner({ PATH: '/nonexistent', SBX_PATH: '/usr/bin:/bin' }, 'sh', '-c', 'echo ok')
  assert.equal(r.status, 0)
  assert.equal(r.stdout, 'ok\n')
})

test('fails without SBX_PATH and does not run the command', () => {
  for (const env of [{ PATH: '/usr/bin:/bin' }, { PATH: '/usr/bin:/bin', SBX_PATH: '' }]) {
    const r = runInner(env, '/bin/sh', '-c', 'echo ran')
    assert.equal(r.status, 1)
    assert.equal(r.stdout, '')
    assert.match(r.stderr, /SBX_PATH is not set/)
  }
})

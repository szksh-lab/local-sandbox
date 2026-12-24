import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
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

// These run outside a sandbox, where the real reaper.pl must never run: they
// use a copy of inner.sh next to a fake reaper.pl, which only records that it
// started (and its arguments). reaper.pl itself is tested in sandboxes in
// reaper.test.mjs.
const fakeLib = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inner-test-')))
  fs.copyFileSync(innerSh, path.join(d, 'inner.sh'))
  fs.writeFileSync(path.join(d, 'reaper.pl'), 'open(my $f, ">>", (__FILE__ =~ s{[^/]+$}{}r) . "started") or die; print $f join("|", @ARGV), "\n";\n')
  return d
}
const runFake = (d, env, fd3, ...args) =>
  spawnSync('/bin/bash', [path.join(d, 'inner.sh'), ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', ...(fd3 ? ['pipe'] : [])] })
const started = (d) => (fs.existsSync(path.join(d, 'started')) ? fs.readFileSync(path.join(d, 'started'), 'utf8') : undefined)
const fd3State = '{ : >&3; } 2>/dev/null && echo open || echo closed; echo "${SBX_LAUNCHER_PID-unset} ${SBX_MARKER-unset}"'
const base = { PATH: '/usr/bin:/bin', SBX_PATH: '/usr/bin:/bin' }

test('starts the cleanup process with the launcher pid and the marker, and hides fd 3 and the variables from the command', () => {
  const d = fakeLib()
  try {
    const r = runFake(d, { ...base, SBX_LAUNCHER_PID: '123', SBX_MARKER: '/m/local-sandbox' }, true, '/bin/bash', '-c', fd3State)
    assert.equal(r.stderr, '')
    assert.equal(r.status, 0)
    assert.equal(r.stdout, 'closed\nunset unset\n')
    assert.equal(started(d), '123|/m/local-sandbox\n')
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('starts the cleanup process without SBX_MARKER (set -u)', () => {
  const d = fakeLib()
  try {
    const r = runFake(d, { ...base, SBX_LAUNCHER_PID: '123' }, true, '/bin/bash', '-c', 'echo ran')
    assert.equal(r.status, 0)
    assert.equal(r.stdout, 'ran\n')
    assert.equal(started(d), '123|\n')
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('does not start the cleanup process without SBX_LAUNCHER_PID, and closes fd 3', () => {
  const d = fakeLib()
  try {
    const r = runFake(d, { ...base, SBX_MARKER: '/x' }, true, '/bin/bash', '-c', fd3State)
    assert.equal(r.stderr, '')
    assert.equal(r.status, 0)
    assert.equal(r.stdout, 'closed\nunset unset\n')
    assert.equal(started(d), undefined)
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('does not start the cleanup process without fd 3', () => {
  const d = fakeLib()
  try {
    const r = runFake(d, { ...base, SBX_LAUNCHER_PID: '123' }, false, '/bin/bash', '-c', fd3State)
    assert.equal(r.status, 0)
    assert.equal(r.stdout, 'closed\nunset unset\n')
    assert.equal(started(d), undefined)
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('runs the command when the cleanup process fails', () => {
  const d = fakeLib()
  try {
    fs.writeFileSync(path.join(d, 'reaper.pl'), 'exit 3;\n')
    const r = runFake(d, { ...base, SBX_LAUNCHER_PID: '123' }, true, '/bin/bash', '-c', 'echo ran')
    assert.equal(r.status, 0)
    assert.equal(r.stdout, 'ran\n')
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

const hupState = "/usr/bin/perl -e 'print $SIG{HUP} // q(default), qq(\\n)'; echo \"${SBX_NOHUP-unset}\""

test('SBX_NOHUP=1 starts the command with SIGHUP ignored, and hides the variable', () => {
  const r = runInner({ ...base, SBX_NOHUP: '1' }, '/bin/bash', '-c', hupState)
  assert.equal(r.stderr, '')
  assert.equal(r.status, 0)
  assert.equal(r.stdout, 'IGNORE\nunset\n')
})

test('without SBX_NOHUP=1 the command gets SIGHUP as usual', () => {
  for (const env of [base, { ...base, SBX_NOHUP: '0' }]) {
    const r = runInner(env, '/bin/bash', '-c', hupState)
    assert.equal(r.status, 0)
    assert.equal(r.stdout, 'default\nunset\n')
  }
})

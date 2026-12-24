import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendProfileRules, assertNewSandbox, markerRules, noTtyRules, oauthCallbackRules, ptyRules, ttyRules } from '../lib/profile.mjs'

const restrictTtys = (wrapped, tty) => appendProfileRules(wrapped, ttyRules(tty), { pty: true })

const profile = '(version 1)\n(deny default)\n(allow pseudo-tty)\n(allow file-ioctl (regex #"^/dev/ttys"))'
const cmd = (p) => `env A=1 /usr/bin/sandbox-exec -p '${p}' bash -c 'echo hi'`

test('appends the rules at the end of the profile', () => {
  const out = restrictTtys(cmd(profile), '/dev/ttys047')
  const m = out.match(/-p '([^']*)' bash -c 'echo hi'$/)
  assert.ok(m)
  assert.ok(m[1].startsWith(profile))
  assert.match(m[1], /\(require-not \(literal "\/dev\/ttys047"\)\)/)
  assert.match(m[1], /ioctl-command TIOCSTI/)
})

test('accepts a resolved shell path', () => {
  const out = restrictTtys(`env /usr/bin/sandbox-exec -p '${profile}' /opt/homebrew/bin/bash -c 'a'`, '/dev/ttys1')
  assert.ok(out.endsWith(`TIOCSTI)))\n' /opt/homebrew/bin/bash -c 'a'`))
})

test('refuses another shell', () => {
  assert.throws(() => restrictTtys(`env /usr/bin/sandbox-exec -p '${profile}' /bin/sh -c 'a'`, '/dev/ttys1'))
})

test('refuses an unexpected tty', () => {
  assert.throws(() => restrictTtys(cmd(profile), '/dev/ttys0"x'))
})

test('refuses a profile without pty rules', () => {
  assert.throws(() => restrictTtys(cmd('(version 1)\n(deny default)'), '/dev/ttys1'))
})

test('keeps single quotes in the profile', () => {
  const out = restrictTtys(`env /usr/bin/sandbox-exec -p '(version 1)(allow pseudo-tty); doesn'"'"'t' bash -c 'a'`, '/dev/ttys1')
  assert.ok(out.startsWith(`env /usr/bin/sandbox-exec -p '(version 1)(allow pseudo-tty); doesn'"'"'t\n`))
  assert.ok(out.endsWith(`TIOCSTI)))\n' bash -c 'a'`))
})

test('refuses an unterminated profile', () => {
  assert.throws(() => restrictTtys(`env /usr/bin/sandbox-exec -p '(version 1)(allow pseudo-tty)`, '/dev/ttys1'))
})

test('refuses two sandbox-exec', () => {
  const c = cmd(profile)
  assert.throws(() => restrictTtys(`${c} ${c}`, '/dev/ttys1'))
})

test('rules without pty need no pty rules', () => {
  const out = appendProfileRules(cmd('(version 1)\n(deny default)'), oauthCallbackRules(47391))
  assert.match(out, /network-bind \(local ip "localhost:47391"\)/)
})

test('oauth callback rules allow one port', () => {
  const r = oauthCallbackRules(47391).join('\n')
  assert.match(r, /network-bind \(local ip "localhost:47391"\)/)
  assert.throws(() => oauthCallbackRules(80))
  assert.throws(() => oauthCallbackRules('47391'))
})

const version = 'v1.2.3'

test('markerRules allows the marker directory and denies local-sandbox and the version', () => {
  assert.deepEqual(markerRules('/Users/u/.local/state/local-sandbox/marker', version).slice(1), [
    '(allow file-read-data (subpath "/Users/u/.local/state/local-sandbox/marker"))',
    '(deny file-read-data (literal "/Users/u/.local/state/local-sandbox/marker/local-sandbox"))',
    `(deny file-read-data (literal "/Users/u/.local/state/local-sandbox/marker/${version}"))`,
  ])
})

test('markerRules accepts prereleases and development versions', () => {
  for (const v of ['v1.2.3-1', 'v1.2.3-rc.1+x', `v0.0.0-${'a'.repeat(40)}`]) assert.doesNotThrow(() => markerRules('/m', v), v)
})

test('markerRules refuses unexpected paths and names', () => {
  assert.throws(() => markerRules('m', version))
  assert.throws(() => markerRules('/m"x', version))
  assert.throws(() => markerRules('/m\\x', version))
  assert.throws(() => markerRules('/m\nx', version))
  assert.throws(() => markerRules('/m', 'local-sandbox'))
  assert.throws(() => markerRules('/m', 'v1/../x'))
  assert.throws(() => markerRules('/m', `${version}"`))
})

test('pty rules deny opening the pty by its path, and other terminals', () => {
  const r = ptyRules('/dev/ttys012').join('\n')
  assert.match(r, /\(require-not \(literal "\/dev\/ttys012"\)\)/)
  assert.match(r, /\(deny file-read-data file-write\* \(literal "\/dev\/ttys012"\)\)/)
  assert.match(r, /ioctl-command TIOCSTI/)
  // The deny of the pty's path comes after the rule that leaves it out.
  assert.ok(r.indexOf('(deny file-read-data file-write*') > r.indexOf('require-not'))
  assert.throws(() => ptyRules('/dev/ttys0"x'))
})

test('pty rules leave out every pty given, and deny opening each by its path', () => {
  const r = ptyRules(['/dev/ttys012', '/dev/ttys013']).join('\n')
  // One rule denies the other terminals: a terminal is denied only if it is none of them.
  assert.match(r, /\(require-all \(regex #"\^\/dev\/ttys"\) \(require-not \(literal "\/dev\/ttys012"\)\) \(require-not \(literal "\/dev\/ttys013"\)\)\)/)
  assert.match(r, /\(deny file-read-data file-write\* \(literal "\/dev\/ttys012"\)\)/)
  assert.match(r, /\(deny file-read-data file-write\* \(literal "\/dev\/ttys013"\)\)/)
  assert.match(r, /ioctl-command TIOCSTI/)
  assert.throws(() => ptyRules(['/dev/ttys012', '/dev/ttys0"x']))
  assert.throws(() => ptyRules([]))
})

test('no-tty rules deny every terminal and TIOCSTI', () => {
  const r = noTtyRules().join('\n')
  assert.match(r, /\(deny file-read\* file-write\* file-ioctl \(regex #"\^\/dev\/ttys"\)\)/)
  assert.doesNotMatch(r, /require-not/)
  assert.match(r, /ioctl-command TIOCSTI/)
  // It can be appended without srt's pty rules.
  const out = appendProfileRules(cmd('(version 1)\n(deny default)'), noTtyRules())
  assert.match(out, /\(regex #"\^\/dev\/ttys"\)\)/)
})

test('assertNewSandbox accepts the command srt makes for a new sandbox', () => {
  assertNewSandbox(`env A=1 /usr/bin/sandbox-exec -p '(version 1)' bash -c 'a'`)
  assertNewSandbox(`/usr/bin/env /usr/bin/sandbox-exec -p '(version 1)' bash -c 'a'`)
})

test('assertNewSandbox refuses a command that may run without a new sandbox', () => {
  for (const w of [`/bin/sh -pc '/usr/bin/sandbox-exec -p x /usr/bin/true; exec env /usr/bin/sandbox-exec -p y bash -c a' /bin/sh`, `bash -c 'a'`, ` env /usr/bin/sandbox-exec`]) {
    assert.throws(() => assertNewSandbox(w), /does not start a sandbox of its own/)
  }
})

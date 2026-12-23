import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendProfileRules, oauthCallbackRules, restrictTtys } from '../lib/profile.mjs'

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

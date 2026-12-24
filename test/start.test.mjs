import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { makeTmpdir } from './tmpdir.mjs'

const startSh = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'start.sh')

// A copy of start.sh in root (a string or a Buffer), without the rest of the
// archive: it stops at its first check of the install directory, whose message
// has root in it. Out of a sandbox that is "<root>/VERSION is missing"; in one,
// where the temporary directories are where the sandbox writes, "local-sandbox
// is installed in <root>, ...". It is run through link (an ASCII path) when
// given: a Buffer argument would reach bash with its invalid UTF-8 replaced.
const runCopy = (d, root, link) => {
  const lib = Buffer.concat([Buffer.from(root), Buffer.from('/lib')])
  fs.mkdirSync(lib, { recursive: true })
  fs.copyFileSync(startSh, Buffer.concat([lib, Buffer.from('/start.sh')]))
  let script = Buffer.concat([lib, Buffer.from('/start.sh')]).toString()
  if (link) {
    fs.symlinkSync(Buffer.from(root), link)
    script = path.join(link, 'lib', 'start.sh')
  }
  return spawnSync('/bin/bash', [script, 'claude'], { env: { PATH: '/usr/bin:/bin', HOME: d }, encoding: 'utf8' })
}

const assertOneLine = (r, escapedRoot) => {
  assert.equal(r.status, 1)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, /^sandbox: [^\n]*\n$/)
  assert.ok(r.stderr.includes(escapedRoot), r.stderr)
}

test('die escapes the controls in a message, on one line', () => {
  const d = fs.realpathSync(makeTmpdir('start-test-'))
  const root = path.join(d, 'x\nsandbox: forged\x1b]0;t\x07\t\x7f\u009b\u0080あé\\%s')
  const r = runCopy(d, root)
  assertOneLine(r, `${d}/x\\x0Asandbox: forged\\x1B]0;t\\x07\\x09\\x7F\\u009B\\u0080あé\\%s`)
})

// macOS (APFS) refuses names that are not valid UTF-8.
test('die escapes the bytes that are not valid UTF-8', { skip: process.platform !== 'linux' && 'names must be UTF-8' }, () => {
  const d = fs.realpathSync(makeTmpdir('start-test-'))
  // 0xFF, a lone continuation byte, an overlong U+009B, a surrogate, and a
  // character cut short; U+10FFFF and U+00A0 are valid.
  const root = Buffer.concat([
    Buffer.from(`${d}/y`),
    Buffer.from([0xff, 0x9b, 0xe0, 0x82, 0x9b, 0xed, 0xa0, 0x80, 0xf4, 0x8f, 0xbf, 0xbf, 0xc2, 0xa0, 0xe3, 0x81]),
    Buffer.from('z'),
  ])
  const r = runCopy(d, root, path.join(d, 'link'))
  assertOneLine(r, `${d}/y\\xFF\\x9B\\xE0\\x82\\x9B\\xED\\xA0\\x80\u{10FFFF}\u00A0\\xE3\\x81z`)
})

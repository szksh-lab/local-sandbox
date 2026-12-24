// lib/main.mjs replaces the methods of console (escapeConsole) before srt is
// evaluated: node-forge, under srt, keeps console.error and the others when
// its lib/log.js is evaluated, and would not get a later replacement. srt's own
// debug log reads console on each call, so the smoke test cannot tell the order.
// It runs the source with Bun without compiling, which in some cases evaluates
// node-forge (CommonJS) earlier than the compiled executable does.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { makeTmpdir } from './tmpdir.mjs'

const repo = path.join(import.meta.dirname, '..')
const MARKER = 'console-order-check' // and the code 42: see console-order-hook.mjs

test('console is replaced before srt (node-forge) is evaluated, from the entry of the launcher', () => {
  // --bogus: the launcher ends at once if the hook did not stop it.
  const r = spawnSync(process.execPath, ['--preload', path.join(import.meta.dirname, 'console-order-hook.mjs'), path.join(repo, 'lib/main.mjs'), 'launcher', '--bogus'], {
    env: { ...process.env, HOME: makeTmpdir('sbx-console-order-') },
    encoding: 'utf8',
    timeout: 60_000,
  })
  // Only the marker's line: Bun may color the line (FORCE_COLOR).
  assert.ok(
    !r.stderr.includes(`${MARKER}\x1b`),
    `escapeConsole is not called before srt (node-forge) is evaluated: the line from node-forge's lib/log.js has a raw ESC\n${r.stderr}`,
  )
  assert.ok(
    r.stderr.includes(`${MARKER}\\x1B[31m`),
    `node-forge's lib/log.js was not evaluated from lib/main.mjs launcher (srt or node-forge may have changed: see this test)\nstatus: ${r.status}\n${r.stderr}`,
  )
  assert.equal(r.status, 42)
})

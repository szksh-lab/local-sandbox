// console-order.test.mjs checks the order of escapeConsole and srt (node-forge)
// with Bun without compiling. This checks it in an executable compiled as
// scripts/build.sh does, because the order of the modules there depends on
// Bun's bundler. The release executable itself can't be checked: nothing can
// be put into it from outside.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { CODE, MARKER, consoleOrderPlugin } from './console-order-plugin.mjs'
import { makeTmpdir } from './tmpdir.mjs'

const repo = path.join(import.meta.dirname, '..')

test('console is replaced before srt (node-forge) is evaluated, in the compiled executable', { timeout: 120_000 }, async () => {
  // Removed here, not with makeTmpdir: its removal can come only after another
  // test file in a run of bun test, and the executable is about 140 MB.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-console-order-compiled-'))
  try {
    const exe = path.join(dir, 'local-sandbox')
    // As scripts/build.sh, except the target (this machine's). A failure throws
    // with the logs of Bun.
    await Bun.build({
      entrypoints: [path.join(repo, 'lib/main.mjs')],
      compile: { outfile: exe, autoloadDotenv: false, autoloadBunfig: false },
      define: { LOCAL_SANDBOX_COMPILED: 'true' },
      plugins: [consoleOrderPlugin],
    })
    // --bogus: the launcher ends at once if the plugin did not stop it.
    const r = spawnSync(exe, ['launcher', '--bogus'], {
      env: { ...process.env, HOME: makeTmpdir('sbx-console-order-compiled-home-') },
      encoding: 'utf8',
      timeout: 60_000,
    })
    // Only the marker's line: Bun may color the line (FORCE_COLOR).
    assert.ok(
      !r.stderr.includes(`${MARKER}\x1b`),
      `escapeConsole is not called before srt (node-forge) is evaluated in the compiled executable: the line from node-forge's lib/log.js has a raw ESC\n${r.stderr}`,
    )
    assert.ok(
      r.stderr.includes(`${MARKER}\\x1B[31m`),
      `node-forge's lib/log.js was not evaluated in the executable compiled from lib/main.mjs (srt or node-forge may have changed: see this test)\nstatus: ${r.status}\n${r.stderr}`,
    )
    assert.equal(r.status, CODE)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

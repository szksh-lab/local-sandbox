// collect-ca writes its messages with the controls escaped, as the launcher
// does: a name made in the sandbox in a config error cannot send control
// sequences to the terminal nor start a line of its own.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { makeTmpdir } from './tmpdir.mjs'

const repo = path.join(import.meta.dirname, '..')

test('a config error with a name made in the sandbox is written escaped', () => {
  const h = fs.realpathSync(makeTmpdir('sbx-collect-ca-'))
  // ~/l is a symlink to a directory whose name has ESC, LF and [.
  const name = 'q\x1b]0;pwned\x07\nsandbox: error: fake ['
  fs.mkdirSync(path.join(h, name))
  fs.symlinkSync(path.join(h, name), path.join(h, 'l'))
  const dir = path.join(h, '.config/local-sandbox')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ extraWrite: [{ dir: '~/l', files: ['*'] }] }))
  const env = { ...process.env, HOME: h }
  // Not the config of the user running the tests.
  delete env.XDG_CONFIG_HOME
  const r = spawnSync(process.execPath, [path.join(repo, 'lib/collect-ca.mjs'), path.join(h, 'ca.pem')], { env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(r.status, 1, r.stderr)
  assert.ok(r.stderr.includes(`extraWrite: dir ~/l (${h}/q\\x1B]0;pwned\\x07\\x0Asandbox: error: fake [) cannot have *, ?, [ or ]`), r.stderr)
  assert.ok(!r.stderr.includes('\x1b'), r.stderr)
  assert.ok(!r.stderr.split('\n').some((l) => l.startsWith('sandbox: error: fake')), r.stderr)
})

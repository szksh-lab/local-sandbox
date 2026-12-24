import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ghSh = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'gh')

// A "real" gh that prints the marker and its arguments, and a git repository
// for the owner of origin.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-gh-test-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))
const binDir = path.join(dir, 'bin')
fs.mkdirSync(binDir)
fs.writeFileSync(path.join(binDir, 'gh'), '#!/bin/bash\nprintf "%s\\n" "$GH_TOKEN" "$@"\n', { mode: 0o755 })
const repo = path.join(dir, 'repo')
// /usr/bin/git is run here first, with the environment of runGh: its first run
// on a machine writes a cache of Xcode's paths, which `ulimit -f 0` below kills.
for (const args of [
  ['init', '-q', repo],
  ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/Org-B/repo.git'],
]) {
  const r = spawnSync('/usr/bin/git', args, { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}

// `ulimit -f 0`: no file can be written, like the temporary files bash 3.2
// makes for here-documents in /tmp or the current directory, which the sandbox
// may not be able to write.
const runGh = (env, ...args) =>
  spawnSync('/bin/bash', ['-c', 'ulimit -f 0; exec /bin/bash "$@"', 'bash', ghSh, ...args], {
    cwd: repo,
    env: { PATH: `${path.dirname(ghSh)}:${binDir}:/usr/bin:/bin`, ...env },
    encoding: 'utf8',
  })

const check = (env, marker) => {
  const r = runGh(env, 'repo', 'view')
  assert.equal(r.stderr, '')
  assert.equal(r.status, 0)
  assert.equal(r.stdout, `${marker}\nrepo\nview\n`)
}

test('uses the owner of origin when it is listed', () => {
  check({ SBX_ORGS_RESOLVED: 'org-a,org-b', SBX_DEFAULT_ORG: 'org-a' }, 'sbx-org-org-b')
})

test('uses the default organization when the owner is not listed', () => {
  check({ SBX_ORGS_RESOLVED: 'org-a', SBX_DEFAULT_ORG: 'org-a' }, 'sbx-org-org-a')
})

test('works without organizations', () => {
  check({}, 'sbx-org-none')
  check({ SBX_ORGS_RESOLVED: '' }, 'sbx-org-none')
})

test('SBX_GH_ORG chooses the organization', () => {
  check({ SBX_ORGS_RESOLVED: 'org-a,org-b', SBX_GH_ORG: 'ORG-A' }, 'sbx-org-org-a')
  check({ SBX_ORGS_RESOLVED: 'org-a,org-b', SBX_GH_ORG: 'other' }, 'sbx-org-none')
})

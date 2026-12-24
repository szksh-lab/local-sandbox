import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { isUnder, sandboxMemorySources, slugOf } from '../lib/memory-source.mjs'

// The real path: on macOS the tmpdir is under /var, a symlink to /private/var.
const tmpdir = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'memory-source-test-')))
const mkdirs = (...dirs) => {
  for (const d of dirs) fs.mkdirSync(d, { recursive: true })
}
const sbxRepos = '/home/u/.local/share/local-sandbox/repos/github.com'
const fixedRoots = ['/home/u/.local/share/local-sandbox', '/tmp/claude', '/private/tmp/claude']
const sourcesOf = (dir, outerRepos, writableRoots = fixedRoots) =>
  sandboxMemorySources(dir, { sbxRepos, outerRepos, writableRoots })
const plainTargets = (owner, repo) => [path.join(sbxRepos, owner, repo)]
const hubTargets = (owner, repo) => [path.join(sbxRepos, owner, `${repo}+worktrees`, '.bare'), path.join(sbxRepos, owner, repo)]

test('slugOf: different paths can share a slug', () => {
  assert.equal(slugOf('/r/C/FO-x'), '-r-C-FO-x')
  assert.equal(slugOf('/r/C-FO/x'), '-r-C-FO-x')
  assert.equal(slugOf('/r/C-FO/x+worktrees/.bare'), '-r-C-FO-x-worktrees--bare')
})

test('isUnder: strictly below', () => {
  assert.equal(isUnder('/a/b', '/a'), true)
  assert.equal(isUnder('/a', '/a'), false)
  assert.equal(isUnder('/ab', '/a'), false)
  assert.equal(isUnder('/a/b', '/a/'), true)
})

test('plain clone: the outside plain clone', () => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO/x'))
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C-FO/x'), [root]), {
    sources: [{ source: path.join(root, 'C-FO/x'), targets: plainTargets('C-FO', 'x') }],
    skipped: [],
  })
})

test('plain clone: a directory in it is the same repository', () => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO/x'))
  const { sources } = sourcesOf(path.join(sbxRepos, 'C-FO/x/lib/foo'), [root])
  assert.deepEqual(sources, [{ source: path.join(root, 'C-FO/x'), targets: plainTargets('C-FO', 'x') }])
})

test('worktree: the outside hub first, then the plain clone', () => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO/x+worktrees/.bare'), path.join(root, 'C-FO/x'))
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C-FO/x+worktrees/main'), [root]), {
    sources: [
      { source: path.join(root, 'C-FO/x+worktrees/.bare'), targets: hubTargets('C-FO', 'x') },
      { source: path.join(root, 'C-FO/x'), targets: hubTargets('C-FO', 'x') },
    ],
    skipped: [],
  })
})

test('a sandbox name whose slug collides with an outside repository copies nothing', () => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO/x'))
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C/FO-x'), [root]), { sources: [], skipped: [] })
})

test('a repository that does not exist outside copies nothing and is not logged', () => {
  const root = tmpdir()
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C-FO/x'), [root]), { sources: [], skipped: [] })
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C-FO/x'), [path.join(root, 'missing')]), { sources: [], skipped: [] })
})

test('a file is skipped', () => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO'))
  fs.writeFileSync(path.join(root, 'C-FO/x'), '')
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C-FO/x'), [root]), {
    sources: [],
    skipped: [{ source: path.join(root, 'C-FO/x'), reason: 'not a directory' }],
  })
})

test('a symlink below the outerRepos entry is skipped', () => {
  const root = tmpdir()
  const elsewhere = tmpdir()
  mkdirs(path.join(root, 'C-FO'), path.join(elsewhere, 'y'))
  fs.symlinkSync(path.join(elsewhere, 'y'), path.join(root, 'C-FO/x'))
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C-FO/x'), [root]), {
    sources: [],
    skipped: [{ source: path.join(root, 'C-FO/x'), reason: `${path.join(root, 'C-FO/x')} is a symlink` }],
  })
})

test('a symlinked owner directory is skipped', () => {
  const root = tmpdir()
  const elsewhere = tmpdir()
  mkdirs(path.join(elsewhere, 'x'))
  fs.symlinkSync(elsewhere, path.join(root, 'C-FO'))
  const { sources, skipped } = sourcesOf(path.join(sbxRepos, 'C-FO/x'), [root])
  assert.deepEqual(sources, [])
  assert.deepEqual(skipped, [{ source: path.join(root, 'C-FO/x'), reason: `${path.join(root, 'C-FO')} is a symlink` }])
})

test('the outerRepos entry itself may be a symlink', () => {
  const real = tmpdir()
  const links = tmpdir()
  mkdirs(path.join(real, 'C-FO/x'))
  const root = path.join(links, 'repos')
  fs.symlinkSync(real, root)
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C-FO/x'), [root]), {
    sources: [{ source: path.join(root, 'C-FO/x'), targets: plainTargets('C-FO', 'x') }],
    skipped: [],
  })
})

test('below an extraWrite dir is skipped', () => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO/x'))
  const w = path.join(root, 'C-FO')
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C-FO/x'), [root], [...fixedRoots, w]), {
    sources: [],
    skipped: [{ source: path.join(root, 'C-FO/x'), reason: `under ${w}, which the sandbox can write` }],
  })
})

test('below an extraWrite dir given in another letter case is skipped', (t) => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO/x'))
  if (!fs.existsSync(path.join(root, 'c-fo'))) return t.skip('the file system is case-sensitive')
  const { sources, skipped } = sourcesOf(path.join(sbxRepos, 'C-FO/x'), [root], [...fixedRoots, path.join(root, 'c-fo')])
  assert.deepEqual(sources, [])
  assert.equal(skipped.length, 1)
})

test('an extraWrite dir itself is taken', () => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO/x'))
  const { sources } = sourcesOf(path.join(sbxRepos, 'C-FO/x'), [root], [...fixedRoots, path.join(root, 'C-FO/x')])
  assert.deepEqual(sources, [{ source: path.join(root, 'C-FO/x'), targets: plainTargets('C-FO', 'x') }])
})

test('another letter case than the outside directory is not taken', () => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO/x'))
  const caseInsensitive = fs.existsSync(path.join(root, 'c-fo'))
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'c-fo/x'), [root]), {
    sources: [],
    // On a case-sensitive file system it does not exist outside.
    skipped: caseInsensitive
      ? [{ source: path.join(root, 'c-fo/x'), reason: 'the name differs from the real one (letter case)' }]
      : [],
  })
})

test('fewer than two parts copies nothing', () => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO'))
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C-FO'), [root]), { sources: [], skipped: [] })
})

test('the +worktrees directory itself copies nothing', () => {
  const root = tmpdir()
  mkdirs(path.join(root, 'C-FO/x+worktrees/.bare'), path.join(root, 'C-FO/x'))
  assert.deepEqual(sourcesOf(path.join(sbxRepos, 'C-FO/x+worktrees'), [root]), { sources: [], skipped: [] })
})

test('the candidates follow the order of outerRepos', () => {
  const a = tmpdir()
  const b = tmpdir()
  mkdirs(path.join(a, 'C-FO/x'), path.join(b, 'C-FO/x+worktrees/.bare'))
  const { sources } = sourcesOf(path.join(sbxRepos, 'C-FO/x'), [a, b])
  assert.deepEqual(
    sources.map((s) => s.source),
    [path.join(a, 'C-FO/x'), path.join(b, 'C-FO/x+worktrees/.bare')],
  )
})

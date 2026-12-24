import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSnapshot, readLock, resolvePackages } from '../scripts/dependency-snapshot.mjs'

const lockOf = (packages, root = {}) => ({ lockfileVersion: 2, workspaces: { '': root }, packages })
const relationships = (lock) =>
  Object.fromEntries(Object.entries(resolvePackages(lock)).map(([purl, p]) => [purl, p.relationship]))

test('resolvePackages tells direct dependencies from indirect ones', () => {
  const lock = lockOf(
    { '@a/b': ['@a/b@1.0.0', '', {}, ''], c: ['c@2.0.0-rc.1', '', {}, ''], d: ['d@3.0.0', '', {}, ''] },
    { dependencies: { '@a/b': '1.0.0' }, devDependencies: { c: '2.0.0-rc.1' } },
  )
  assert.deepEqual(relationships(lock), {
    'pkg:npm/%40a/b@1.0.0': 'direct',
    'pkg:npm/c@2.0.0-rc.1': 'direct',
    'pkg:npm/d@3.0.0': 'indirect',
  })
})

test('resolvePackages keeps every version of a package', () => {
  const lock = lockOf(
    { debug: ['debug@2.6.9', '', {}, ''], ms: ['ms@2.1.3', '', {}, ''], 'debug/ms': ['ms@2.0.0', '', {}, ''] },
    { dependencies: { debug: '2.6.9', ms: '2.1.3' } },
  )
  assert.deepEqual(relationships(lock), {
    'pkg:npm/debug@2.6.9': 'direct',
    'pkg:npm/ms@2.1.3': 'direct',
    'pkg:npm/ms@2.0.0': 'indirect',
  })
})

test('resolvePackages keeps a version used both directly and indirectly as direct', () => {
  const alias = ['ms@2.0.0', '', {}, '']
  const root = { dependencies: { 'ms-old': 'npm:ms@2.0.0' } }
  for (const packages of [{ 'ms-old': alias, 'debug/ms': alias }, { 'debug/ms': alias, 'ms-old': alias }]) {
    assert.deepEqual(relationships(lockOf(packages, root)), { 'pkg:npm/ms@2.0.0': 'direct' })
  }
})

test('resolvePackages refuses packages that are not from the npm registry', () => {
  for (const pkg of [
    ['a@github:o/a#0123456', {}, 'o-a-0123456'],
    ['a@git+ssh://git@github.com/o/a.git#0123456', {}, ''],
    ['a@https://example.com/a-1.0.0.tgz', {}, ''],
    ['a@file:a', {}],
    ['a@workspace:a'],
    ['a@1.0.0', 'https://registry.example.com/a.tgz', {}, ''],
  ]) {
    assert.throws(() => resolvePackages(lockOf({ a: pkg })), /not from the npm registry/, pkg[0])
  }
})

test('resolvePackages refuses lock files of other formats', () => {
  assert.throws(() => resolvePackages({ ...lockOf({}), lockfileVersion: 3 }), /unsupported lockfileVersion: 3/)
  assert.throws(() => resolvePackages({ lockfileVersion: 2 }), /no root workspace/)
})

// This fails in pull requests that make bun.lock something this can't read.
test("createSnapshot has every package of the repository's bun.lock", () => {
  const lock = readLock()
  const snapshot = createSnapshot(lock, {
    sha: 'a'.repeat(40),
    ref: 'refs/heads/main',
    repository: 'o/r',
    runId: '1',
    serverUrl: 'https://github.com',
    now: new Date(0),
  })
  const { resolved } = snapshot.manifests['bun.lock']
  const specs = new Set(Object.values(lock.packages).map(([spec]) => spec))
  assert.equal(Object.keys(resolved).length, specs.size)
  assert.equal(snapshot.job.html_url, 'https://github.com/o/r/actions/runs/1')
  assert.equal(snapshot.scanned, '1970-01-01T00:00:00.000Z')
})

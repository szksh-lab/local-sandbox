import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { prepareAquaRoot } from '../lib/aqua.mjs'
import { makeTmpdir } from './tmpdir.mjs'

// A layout like the launcher's: share/{aqua,aqua-policies,cache,repos}, an
// outside aqua root, and a work dir on the same volume.
function setup() {
  const d = fs.realpathSync(makeTmpdir('aqua-test-'))
  const share = path.join(d, 'share')
  const host = path.join(d, 'host/policies')
  const workDir = path.join(d, 'state-tmp')
  fs.mkdirSync(share)
  fs.mkdirSync(workDir)
  const opts = {
    share,
    sbxAquaRoot: path.join(share, 'aqua'),
    cacheAquaRoot: path.join(share, 'cache/aqua'),
    policiesDir: path.join(share, 'aqua-policies'),
    ownDir: path.join(share, 'aqua-policies', share, 'repos'),
    hostPolicies: host,
    workDir,
  }
  return { d, share, host, workDir, opts }
}

const write = (p, body) => {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, body)
}
const read = (p) => fs.readFileSync(p, 'utf8')
// A record as aqua writes it: <root>/policies/<absolute path of the policy file>.
const record = (root, policyFile) => path.join(root, 'policies', policyFile)

test('copies the outside records and keeps the records of the sandbox repos', () => {
  const { share, host, opts } = setup()
  const outer = '/home/u/repos/a/aqua-policy.yaml'
  write(path.join(host, outer), 'outer')
  prepareAquaRoot(opts)
  assert.equal(fs.readlinkSync(path.join(opts.sbxAquaRoot, 'policies')), opts.policiesDir)
  assert.equal(read(record(opts.sbxAquaRoot, outer)), 'outer')

  // The sandbox allows a policy file in its repos.
  const own = path.join(share, 'repos/github.com/o/r/aqua-policy.yaml')
  write(record(opts.sbxAquaRoot, own), 'own')
  // The outside record changes.
  write(path.join(host, outer), 'outer2')
  prepareAquaRoot(opts)
  assert.equal(read(record(opts.sbxAquaRoot, own)), 'own')
  assert.equal(read(record(opts.sbxAquaRoot, outer)), 'outer2')
})

test('leaves the records in place when nothing changed outside', () => {
  const { share, host, opts } = setup()
  write(path.join(host, '/x/aqua-policy.yaml'), 'x')
  // Of the sandbox's repos: not copied, and no difference.
  write(path.join(host, share, 'repos/aqua-policy.yaml'), 'outside')
  prepareAquaRoot(opts)
  const ino = () => fs.statSync(path.join(opts.policiesDir, 'x')).ino
  const first = ino()
  write(path.join(opts.ownDir, 'aqua-policy.yaml'), 'own')
  prepareAquaRoot(opts)
  assert.equal(ino(), first)
  write(path.join(host, '/x/aqua-policy.yaml'), 'y')
  prepareAquaRoot(opts)
  assert.notEqual(ino(), first)
  assert.equal(read(path.join(opts.policiesDir, 'x/aqua-policy.yaml')), 'y')
  assert.equal(read(path.join(opts.ownDir, 'aqua-policy.yaml')), 'own')
})

test('removes the outside records gone from the outside', () => {
  const { host, opts } = setup()
  write(path.join(host, '/x/aqua-policy.yaml'), 'x')
  prepareAquaRoot(opts)
  fs.rmSync(path.join(host, 'x'), { recursive: true })
  prepareAquaRoot(opts)
  assert.equal(fs.existsSync(record(opts.sbxAquaRoot, '/x/aqua-policy.yaml')), false)
})

test('does not copy outside records under the sandbox repos', () => {
  const { share, host, opts } = setup()
  const own = path.join(share, 'repos/github.com/o/r/aqua-policy.yaml')
  write(path.join(host, own), 'from outside')
  prepareAquaRoot(opts)
  assert.equal(fs.existsSync(record(opts.sbxAquaRoot, own)), false)
  assert.equal(fs.statSync(opts.ownDir).isDirectory(), true)
})

test('works without outside records', () => {
  const { opts } = setup()
  prepareAquaRoot(opts)
  assert.equal(fs.statSync(opts.ownDir).isDirectory(), true)
  assert.equal(fs.readlinkSync(path.join(opts.sbxAquaRoot, 'policies')), opts.policiesDir)
})

test('moves the old root in the cache once', () => {
  const { opts } = setup()
  write(path.join(opts.cacheAquaRoot, 'pkgs/p/bin'), 'pkg')
  write(path.join(opts.cacheAquaRoot, 'policies/old/aqua-policy.yaml'), 'old')
  prepareAquaRoot(opts)
  assert.equal(read(path.join(opts.sbxAquaRoot, 'pkgs/p/bin')), 'pkg')
  assert.equal(fs.existsSync(opts.cacheAquaRoot), false)
  // The old records (a directory) are replaced with the symlink.
  assert.equal(fs.lstatSync(path.join(opts.sbxAquaRoot, 'policies')).isSymbolicLink(), true)

  // Made again by an old version: not moved, not touched.
  write(path.join(opts.cacheAquaRoot, 'pkgs/q'), 'q')
  prepareAquaRoot(opts)
  assert.equal(read(path.join(opts.cacheAquaRoot, 'pkgs/q')), 'q')
  assert.equal(fs.existsSync(path.join(opts.sbxAquaRoot, 'pkgs/q')), false)
})

test('does not move the old root if it is a symlink', () => {
  const { d, opts } = setup()
  const outside = path.join(d, 'outside')
  write(path.join(outside, 'secret'), 's')
  fs.mkdirSync(path.dirname(opts.cacheAquaRoot), { recursive: true })
  fs.symlinkSync(outside, opts.cacheAquaRoot)
  prepareAquaRoot(opts)
  assert.equal(fs.lstatSync(opts.sbxAquaRoot).isSymbolicLink(), false)
  assert.equal(fs.existsSync(path.join(opts.sbxAquaRoot, 'secret')), false)
  assert.equal(read(path.join(outside, 'secret')), 's')
})

test('replaces a symlink at the root with a directory', () => {
  const { d, opts } = setup()
  const outside = path.join(d, 'outside')
  write(path.join(outside, 'secret'), 's')
  fs.symlinkSync(outside, opts.sbxAquaRoot)
  prepareAquaRoot(opts)
  assert.equal(fs.lstatSync(opts.sbxAquaRoot).isDirectory(), true)
  assert.equal(read(path.join(outside, 'secret')), 's')
  assert.deepEqual(fs.readdirSync(outside), ['secret'])
})

test('replaces whatever the sandbox put at policies', () => {
  for (const make of [
    (p, d) => fs.symlinkSync(d, p),
    (p) => fs.writeFileSync(p, 'x'),
    (p) => write(path.join(p, 'a/b'), 'x'),
  ]) {
    const { d, opts } = setup()
    const outside = path.join(d, 'outside')
    write(path.join(outside, 'secret'), 's')
    fs.mkdirSync(opts.sbxAquaRoot)
    make(path.join(opts.sbxAquaRoot, 'policies'), outside)
    prepareAquaRoot(opts)
    assert.equal(fs.readlinkSync(path.join(opts.sbxAquaRoot, 'policies')), opts.policiesDir)
    assert.deepEqual(fs.readdirSync(outside), ['secret'])
  }
})

test('leaves nothing in the work dir', () => {
  const { host, workDir, opts } = setup()
  write(path.join(host, '/x/aqua-policy.yaml'), 'x')
  prepareAquaRoot(opts)
  prepareAquaRoot(opts)
  assert.deepEqual(fs.readdirSync(workDir), [])
})

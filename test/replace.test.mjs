import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { replaceWith } from '../lib/replace.mjs'

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'replace-test-'))
const work = (d) => {
  const w = path.join(d, '..', `${path.basename(d)}-work`)
  fs.mkdirSync(w, { recursive: true })
  return w
}
const mkdirWith = (d, name, body) => {
  fs.mkdirSync(d)
  fs.writeFileSync(path.join(d, name), body)
}

test('creates a new entry', () => {
  const d = tmpdir()
  replaceWith(path.join(d, 'a'), (t) => fs.writeFileSync(t, 'x'), work(d))
  assert.equal(fs.readFileSync(path.join(d, 'a'), 'utf8'), 'x')
})

test('replaces a non-empty directory', () => {
  const d = tmpdir()
  mkdirWith(path.join(d, 'a'), 'old', '1')
  replaceWith(path.join(d, 'a'), (t) => mkdirWith(t, 'new', '2'), work(d))
  assert.deepEqual(fs.readdirSync(path.join(d, 'a')), ['new'])
  assert.deepEqual(fs.readdirSync(d), ['a'])
})

test('replaces a symlink without touching its target', () => {
  const d = tmpdir()
  const target = path.join(d, 'target')
  mkdirWith(target, 'keep', '1')
  fs.symlinkSync(target, path.join(d, 'a'))
  replaceWith(path.join(d, 'a'), (t) => mkdirWith(t, 'new', '2'), work(d))
  assert.equal(fs.lstatSync(path.join(d, 'a')).isSymbolicLink(), false)
  assert.deepEqual(fs.readdirSync(target), ['keep'])
})

test('replaces a file with a directory', () => {
  const d = tmpdir()
  fs.writeFileSync(path.join(d, 'a'), 'x')
  replaceWith(path.join(d, 'a'), (t) => mkdirWith(t, 'new', '2'), work(d))
  assert.ok(fs.statSync(path.join(d, 'a')).isDirectory())
})

test('leaves nothing in the parent or the work directory', () => {
  const d = tmpdir()
  const w = work(d)
  mkdirWith(path.join(d, 'a'), 'old', '1')
  replaceWith(path.join(d, 'a'), (t) => mkdirWith(t, 'new', '2'), w)
  assert.deepEqual(fs.readdirSync(d), ['a'])
  assert.deepEqual(fs.readdirSync(w), [])
})

test('needs a work directory', () => {
  assert.throws(() => replaceWith('/nonexistent/a', () => {}))
})

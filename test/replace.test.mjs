import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { ReplacedError, ensureDirAt, inExistingDir, inRealDir, removeAt, replaceAt, replaceWith, splitRel } from '../lib/replace.mjs'
import { makeTmpdir, removeAfter } from './tmpdir.mjs'

const tmpdir = () => makeTmpdir('replace-test-')
const work = (d) => {
  const w = path.join(d, '..', `${path.basename(d)}-work`)
  fs.mkdirSync(w, { recursive: true })
  removeAfter(w)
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

// A root the sandbox cannot replace, its work dir, and a directory outside
// with something in it that must never change.
const setup = () => {
  const d = fs.realpathSync(tmpdir())
  const root = path.join(d, 'root')
  const w = path.join(d, 'work')
  const outside = path.join(d, 'outside')
  fs.mkdirSync(root)
  fs.mkdirSync(w)
  fs.mkdirSync(path.join(outside, 'memory'), { recursive: true })
  fs.writeFileSync(path.join(outside, 'memory', 'keep'), 'outside')
  const outsideUnchanged = () => {
    assert.deepEqual(fs.readdirSync(outside), ['memory'])
    assert.deepEqual(fs.readdirSync(path.join(outside, 'memory')), ['keep'])
    assert.equal(fs.readFileSync(path.join(outside, 'memory', 'keep'), 'utf8'), 'outside')
  }
  return { root, w, outside, outsideUnchanged }
}
const newDir = (t) => mkdirWith(t, 'new', '2')

test('replaceAt creates the directories on the way from nothing', () => {
  const { root, w } = setup()
  replaceAt(root, 'projects/slug/memory', newDir, w)
  assert.deepEqual(fs.readdirSync(path.join(root, 'projects/slug/memory')), ['new'])
  assert.deepEqual(fs.readdirSync(w), [])
})

test('replaceAt and removeAt work directly under the root', () => {
  const { root, w } = setup()
  replaceAt(root, 'settings.json', (t) => fs.writeFileSync(t, 'x'), w)
  assert.equal(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'), 'x')
  replaceAt(root, 'settings.json', (t) => fs.writeFileSync(t, 'y'), w)
  assert.equal(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'), 'y')
  removeAt(root, 'settings.json', w)
  removeAt(root, 'CLAUDE.md', w) // nothing there
  assert.deepEqual(fs.readdirSync(root), [])
  assert.deepEqual(fs.readdirSync(w), [])
})

test('a symlink planted on the way is replaced with a directory, outside untouched', () => {
  const { root, w, outside, outsideUnchanged } = setup()
  fs.mkdirSync(path.join(root, 'projects'))
  fs.symlinkSync(outside, path.join(root, 'projects/slug'))
  const replaced = []
  replaceAt(root, 'projects/slug/memory', newDir, w, { onReplaceNonDir: (p) => replaced.push(p) })
  outsideUnchanged()
  assert.equal(fs.lstatSync(path.join(root, 'projects/slug')).isDirectory(), true)
  assert.deepEqual(fs.readdirSync(path.join(root, 'projects/slug/memory')), ['new'])
  assert.deepEqual(replaced, [path.join(root, 'projects/slug')])
})

test('a directory on the way swapped for a symlink before entering it', () => {
  const { root, w, outside, outsideUnchanged } = setup()
  fs.mkdirSync(path.join(root, 'projects/slug'), { recursive: true })
  const back = process.cwd()
  const hooks = {
    beforeChdir: (name) => {
      if (name !== 'slug') return
      fs.renameSync('slug', 'slug.bak')
      fs.symlinkSync(outside, 'slug')
    },
  }
  assert.throws(
    () => replaceAt(root, 'projects/slug/memory', newDir, w, { hooks }),
    (e) => e instanceof ReplacedError && e.path === path.join(root, 'projects/slug'),
  )
  outsideUnchanged()
  assert.equal(process.cwd(), back)
})

test('a directory on the way swapped for a looping symlink', () => {
  const { root, w, outsideUnchanged } = setup()
  fs.mkdirSync(path.join(root, 'plugins'))
  const hooks = {
    beforeChdir: () => {
      fs.renameSync('plugins', 'plugins.bak')
      fs.symlinkSync('plugins', 'plugins')
    },
  }
  assert.throws(() => replaceAt(root, 'plugins/cache', newDir, w, { hooks }), ReplacedError)
  outsideUnchanged()
})

test('the parent swapped for a symlink after entering it is not followed', () => {
  const { root, w, outside, outsideUnchanged } = setup()
  fs.mkdirSync(path.join(root, 'projects/slug'), { recursive: true })
  const options = {
    afterMoveOld: () => {
      fs.renameSync(path.join(root, 'projects/slug'), path.join(root, 'projects/slug.bak'))
      fs.symlinkSync(outside, path.join(root, 'projects/slug'))
    },
  }
  replaceAt(root, 'projects/slug/memory', newDir, w, options)
  outsideUnchanged()
  assert.deepEqual(fs.readdirSync(path.join(root, 'projects/slug.bak/memory')), ['new'])
})

test('a non-empty directory appearing at the destination fails and leaves nothing in the work dir', () => {
  const { root, w } = setup()
  fs.mkdirSync(path.join(root, 'projects/slug/memory'), { recursive: true })
  const dest = path.join(root, 'projects/slug/memory')
  const options = { afterMoveOld: () => mkdirWith(dest, 'other', '3') }
  assert.throws(
    () => replaceAt(root, 'projects/slug/memory', newDir, w, options),
    (e) => e instanceof ReplacedError && e.path === dest,
  )
  assert.deepEqual(fs.readdirSync(w), [])
  assert.deepEqual(fs.readdirSync(dest), ['other'])
})

test('an error of create is not taken for a change', () => {
  const { root, w } = setup()
  const create = (t) => fs.copyFileSync(path.join(root, 'missing'), t)
  assert.throws(
    () => replaceAt(root, 'a', create, w),
    (e) => !(e instanceof ReplacedError) && e.code === 'ENOENT',
  )
})

test('a step that keeps changing fails after three tries', () => {
  const { root, w } = setup()
  let n = 0
  const hooks = {
    beforeMkdir: (name) => {
      if (name === 'projects') fs.writeFileSync(name, '')
    },
    beforeLstat: (name) => {
      if (name !== 'projects') return
      n++
      fs.rmSync(name, { force: true })
    },
  }
  assert.throws(
    () => replaceAt(root, 'projects/slug/memory', newDir, w, { hooks }),
    (e) => e instanceof ReplacedError && e.path === path.join(root, 'projects'),
  )
  assert.equal(n, 3)
})

test('removeAt does not remove what a symlink points to', () => {
  const { root, w, outside, outsideUnchanged } = setup()
  fs.mkdirSync(path.join(root, 'plugins'))
  fs.symlinkSync(path.join(outside, 'memory'), path.join(root, 'plugins/cache'))
  removeAt(root, 'plugins/cache', w)
  outsideUnchanged()
  assert.deepEqual(fs.readdirSync(path.join(root, 'plugins')), [])
  assert.deepEqual(fs.readdirSync(w), [])
})

test('ensureDirAt keeps what is in the directory and replaces a non-directory', () => {
  const { root, w, outside, outsideUnchanged } = setup()
  ensureDirAt(root, 'repos/github.com', w)
  fs.writeFileSync(path.join(root, 'repos/github.com/clone'), 'x')
  ensureDirAt(root, 'repos/github.com', w)
  assert.deepEqual(fs.readdirSync(path.join(root, 'repos/github.com')), ['clone'])
  fs.symlinkSync(outside, path.join(root, 'cache'))
  ensureDirAt(root, 'cache', w)
  outsideUnchanged()
  assert.equal(fs.lstatSync(path.join(root, 'cache')).isDirectory(), true)
})

test('inRealDir restores the current directory', () => {
  const { root, w } = setup()
  const back = process.cwd()
  inRealDir(root, ['a', 'b'], w, (dir) => {
    assert.equal(dir, path.join(root, 'a/b'))
    assert.equal(fs.realpathSync('.'), path.join(root, 'a/b'))
  })
  assert.equal(process.cwd(), back)
})

test('splitRel skips "." and refuses ".." and empty paths', () => {
  assert.deepEqual(splitRel('plugins/./cache'), { parents: ['plugins'], name: 'cache' })
  assert.deepEqual(splitRel('CLAUDE.md'), { parents: [], name: 'CLAUDE.md' })
  for (const bad of ['.', './.', '', 'a/../b', '..']) assert.throws(() => splitRel(bad))
})

test('inExistingDir enters existing directories and returns what fn returns', () => {
  const d = fs.realpathSync(tmpdir())
  fs.mkdirSync(path.join(d, 'a/b'), { recursive: true })
  const back = process.cwd()
  const got = inExistingDir(d, ['a', 'b'], (abs) => [abs, fs.realpathSync('.')])
  assert.deepEqual(got, [path.join(d, 'a/b'), path.join(d, 'a/b')])
  assert.equal(process.cwd(), back)
})

test('inExistingDir does not create, and skips what is missing or not a directory', () => {
  const d = tmpdir()
  fs.writeFileSync(path.join(d, 'f'), '')
  let called = false
  assert.equal(inExistingDir(d, ['missing', 'x'], () => (called = true)), undefined)
  assert.equal(inExistingDir(d, ['f'], () => (called = true)), undefined)
  assert.equal(called, false)
  assert.deepEqual(fs.readdirSync(d), ['f'])
})

test('inExistingDir refuses a symlink step', () => {
  const d = tmpdir()
  fs.mkdirSync(path.join(d, 'target'))
  fs.symlinkSync(path.join(d, 'target'), path.join(d, 'a'))
  assert.throws(() => inExistingDir(d, ['a'], () => {}), (e) => e instanceof ReplacedError && e.path === path.join(d, 'a'))
})

test('inExistingDir notices a step replaced between its check and entering it', () => {
  const d = tmpdir()
  fs.mkdirSync(path.join(d, 'a'))
  fs.mkdirSync(path.join(d, 'outside'))
  const back = process.cwd()
  const beforeChdir = () => {
    fs.renameSync(path.join(d, 'a'), path.join(d, 'gone'))
    fs.symlinkSync(path.join(d, 'outside'), path.join(d, 'a'))
  }
  let called = false
  assert.throws(() => inExistingDir(d, ['a'], () => (called = true), { hooks: { beforeChdir } }), ReplacedError)
  assert.equal(called, false)
  assert.equal(process.cwd(), back)
})

test('the message of ReplacedError shows LF in the path as \\x0A, and path keeps it', () => {
  const e = new ReplacedError('/a/x\nsandbox: error: fake')
  assert.equal(e.message.split('\n').length, 1)
  assert.ok(e.message.startsWith('/a/x\\x0Asandbox: error: fake was changed'))
  assert.equal(e.path, '/a/x\nsandbox: error: fake')
})

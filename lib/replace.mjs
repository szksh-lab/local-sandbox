import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { escapeNewlines } from './term-filter.mjs'

// A place under a directory the sandbox can write was changed while the
// launcher was preparing it. `path` is the place, as an absolute path.
export class ReplacedError extends Error {
  constructor(p) {
    super(`${escapeNewlines(p)} was changed while the launcher was preparing it; another sandbox may be changing it. Start again`)
    this.name = 'ReplacedError'
    this.path = p
  }
}

// Error codes of an operation on an entry the sandbox can change, when the
// entry was changed under the operation.
const CHANGED_CODES = new Set(['ENOENT', 'EEXIST', 'ENOTDIR', 'ENOTEMPTY', 'EISDIR'])
// How many times in a row one step may change before giving up.
const MAX_TRIES = 3

const workName = (workDir, kind) =>
  path.join(workDir, `${kind}-${process.pid}-${crypto.randomBytes(8).toString('hex')}`)

const wrapChanged = (e, p) => (CHANGED_CODES.has(e?.code) ? new ReplacedError(p) : e)

// Replace `dest` with a new entry. The parent of `dest` may be writable from
// the sandbox, so build the new entry in `workDir` (not writable from the
// sandbox, on the same volume) and rename it in; move whatever is at `dest`
// (a directory, a file or a symlink) into `workDir` first and remove it
// there. Nothing is ever removed through a path the sandbox can change.
// `dest` may be relative to the current directory (see replaceAt). The
// parent of an absolute `dest` must not be replaceable from the sandbox.
// onMoveError(e): maps an error of the two renames before it is thrown.
// afterMoveOld(): for tests, called between the two renames.
export function replaceWith(dest, create, workDir, { onMoveError = (e) => e, afterMoveOld } = {}) {
  if (!workDir) throw new Error('replaceWith needs a work directory')
  const tmp = workName(workDir, 'new')
  const old = workName(workDir, 'old')
  create(tmp)
  let moved = false
  try {
    fs.renameSync(dest, old)
    moved = true
  } catch (e) {
    if (e.code !== 'ENOENT') {
      fs.rmSync(tmp, { recursive: true, force: true })
      throw onMoveError(e)
    }
  }
  afterMoveOld?.()
  try {
    fs.renameSync(tmp, dest)
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true })
    if (moved) fs.rmSync(old, { recursive: true, force: true })
    throw onMoveError(e)
  }
  if (moved) fs.rmSync(old, { recursive: true, force: true })
}

// Split a path relative to a root into the directories on the way and the
// last name. Empty and "." segments are skipped, as path.join does.
export function splitRel(rel) {
  const parts = rel.split('/').filter((s) => s !== '' && s !== '.')
  if (parts.length === 0 || parts.includes('..')) throw new Error(`not a path under the root: ${JSON.stringify(rel)}`)
  return { parents: parts.slice(0, -1), name: parts[parts.length - 1] }
}

// Move `name` (relative to the current directory) into `workDir` and remove
// it there. Nothing to do if it does not exist.
function moveAway(name, workDir, onMoveError = (e) => e) {
  const old = workName(workDir, 'old')
  try {
    fs.renameSync(name, old)
  } catch (e) {
    if (e.code === 'ENOENT') return
    throw onMoveError(e)
  }
  fs.rmSync(old, { recursive: true, force: true })
}

// Make `name` (relative to the current directory) a real directory, and
// return its lstat. `abs` is the same place as an absolute path, for errors
// and the log.
function realDirStep(name, abs, workDir, { hooks = {}, onReplaceNonDir } = {}) {
  const changed = (e) => wrapChanged(e, abs)
  for (let i = 0; i < MAX_TRIES; i++) {
    hooks.beforeLstat?.(name)
    let st
    try {
      st = fs.lstatSync(name)
    } catch (e) {
      if (e.code !== 'ENOENT') throw changed(e)
    }
    if (st?.isDirectory()) return st
    if (st) {
      onReplaceNonDir?.(abs)
      moveAway(name, workDir, changed)
    }
    hooks.beforeMkdir?.(name)
    try {
      fs.mkdirSync(name, { mode: 0o700 })
    } catch (e) {
      if (e.code === 'EEXIST') continue
      throw changed(e)
    }
  }
  throw new ReplacedError(abs)
}

// Enter `dir` (relative to the current directory) and check that it is the
// directory `st` describes. Any failure means it was changed.
function enter(dir, st, abs) {
  try {
    process.chdir(dir)
  } catch {
    throw new ReplacedError(abs)
  }
  const now = fs.statSync('.')
  if (now.dev !== st.dev || now.ino !== st.ino) throw new ReplacedError(abs)
}

// Walk from `root` down through `parents` (names of directories), making
// each a real directory, and call fn(abs) with the last one as the current
// directory. `root` must be an absolute directory the sandbox cannot replace.
// Each step is checked to be the directory it entered, so replacing a
// directory on the way with a symlink never leads outside: a directory once
// entered stays the same whatever happens to its path.
// options.hooks: for tests, beforeLstat, beforeMkdir and beforeChdir(name).
// options.onReplaceNonDir(abs): called when a non-directory is replaced.
export function inRealDir(root, parents, workDir, fn, options = {}) {
  if (!workDir) throw new Error('inRealDir needs a work directory')
  const hooks = options.hooks ?? {}
  const back = process.cwd()
  try {
    // root is not replaceable from the sandbox, but the user's own path to
    // it may have symlinks: compare with what it resolves to.
    enter(root, fs.statSync(root), root)
    let abs = root
    for (const name of parents) {
      if (name === '' || name === '.' || name === '..' || name.includes('/')) throw new Error(`not a directory name: ${JSON.stringify(name)}`)
      abs = path.join(abs, name)
      const st = realDirStep(name, abs, workDir, options)
      hooks.beforeChdir?.(name)
      enter(name, st, abs)
    }
    return fn(abs)
  } finally {
    process.chdir(back)
  }
}

// Walk from `root` down through `parents` (names of existing directories)
// without changing anything, and call fn(abs) with the last one as the
// current directory. `root` must be an absolute directory the sandbox cannot
// replace. Returns undefined without calling fn when a step does not exist,
// is not a directory, or cannot be entered (EACCES and so on): nothing
// outside is entered then. Throws ReplacedError when a step is a symlink, or
// when the directory entered is not the one checked, as those mean the
// sandbox replaced it.
// options.symlinkIsMissing(index): whether a symlink at parents[index] is
// skipped as missing instead.
// options.hooks: for tests, beforeChdir(name).
export function inExistingDir(root, parents, fn, { hooks = {}, symlinkIsMissing = () => false } = {}) {
  const back = process.cwd()
  try {
    // Entering root: the user's own path to it may have symlinks.
    try {
      process.chdir(root)
    } catch {
      return undefined
    }
    let abs = root
    for (const [index, name] of parents.entries()) {
      if (name === '' || name === '.' || name === '..' || name.includes('/')) throw new Error(`not a directory name: ${JSON.stringify(name)}`)
      abs = path.join(abs, name)
      let st
      try {
        st = fs.lstatSync(name)
      } catch {
        return undefined
      }
      if (st.isSymbolicLink()) {
        if (symlinkIsMissing(index)) return undefined
        throw new ReplacedError(abs)
      }
      if (!st.isDirectory()) return undefined
      hooks.beforeChdir?.(name)
      let now
      try {
        process.chdir(name)
        now = fs.statSync('.')
      } catch {
        // A failed chdir leaves the current directory where it was.
        return undefined
      }
      if (now.dev !== st.dev || now.ino !== st.ino) throw new ReplacedError(abs)
    }
    return fn(abs)
  } finally {
    process.chdir(back)
  }
}

// Make root/rel a real directory, keeping what is in it.
export function ensureDirAt(root, rel, workDir, options = {}) {
  const { parents, name } = splitRel(rel)
  inRealDir(root, [...parents, name], workDir, () => {}, options)
}

// Replace root/rel with the entry create(tmp) makes in workDir.
export function replaceAt(root, rel, create, workDir, options = {}) {
  const { parents, name } = splitRel(rel)
  inRealDir(
    root,
    parents,
    workDir,
    (dir) => {
      const abs = path.join(dir, name)
      replaceWith(name, create, workDir, { onMoveError: (e) => wrapChanged(e, abs), afterMoveOld: options.afterMoveOld })
    },
    options,
  )
}

// Remove root/rel, if it exists.
export function removeAt(root, rel, workDir, options = {}) {
  const { parents, name } = splitRel(rel)
  inRealDir(root, parents, workDir, (dir) => moveAway(name, workDir, (e) => wrapChanged(e, path.join(dir, name))), options)
}

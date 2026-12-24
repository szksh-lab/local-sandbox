import fs from 'node:fs'
import path from 'node:path'
import { copyRegularFiles, ensureRealDir } from './fsutil.mjs'
import { replaceWith } from './replace.mjs'

// Prepare the sandbox's AQUA_ROOT_DIR and its "policy allow" records.
//
// - share: the parent of sbxAquaRoot and policiesDir. Not writable from the
//   sandbox, so neither can be replaced
// - sbxAquaRoot: the sandbox's AQUA_ROOT_DIR. Its contents are writable from
//   the sandbox
// - cacheAquaRoot: the old AQUA_ROOT_DIR, moved to sbxAquaRoot once
// - policiesDir: the records. The sandbox can write only under ownDir (the
//   records of policy files in the sandbox's repos); every directory down to
//   ownDir is not writable from it. sbxAquaRoot/policies is a symlink to it
// - hostPolicies: the outside records, copied at every start
// - workDir: not writable from the sandbox, on the same volume as share
//
// Nothing the sandbox can write is read: ownDir is moved by rename as a whole.
export function prepareAquaRoot({ share, sbxAquaRoot, cacheAquaRoot, policiesDir, ownDir, hostPolicies, workDir, log = () => {} }) {
  // Move the old root once, so that the installed packages are kept. rename
  // does not follow the last component: if the sandbox replaced cacheAquaRoot
  // with a symlink in the meantime, the symlink is moved and removed below.
  if (!lexists(sbxAquaRoot) && isRealDir(cacheAquaRoot)) {
    fs.renameSync(cacheAquaRoot, sbxAquaRoot)
    log('moved', cacheAquaRoot, 'to', sbxAquaRoot)
  }
  ensureRealDir(share, sbxAquaRoot, log)

  const ownRel = path.relative(policiesDir, ownDir)
  // Unchanged records stay as they are: on Linux a running sandbox has these
  // directories mounted, and would see them empty after they were replaced.
  if (!(isRealDir(policiesDir) && isRealDir(ownDir) && sameRecords(hostPolicies, policiesDir, ownRel))) replaceWith(
    policiesDir,
    (tmp) => {
      if (fs.existsSync(hostPolicies)) copyRegularFiles(hostPolicies, tmp)
      else fs.mkdirSync(tmp, { mode: 0o700 })
      // The outside has no business with the sandbox's repos.
      const tmpOwn = path.join(tmp, ownRel)
      fs.rmSync(tmpOwn, { recursive: true, force: true })
      ensureRealDir(tmp, path.dirname(tmpOwn), log)
      // Last, so that the sandbox's records are missing as briefly as possible.
      // The directories down to ownDir are not writable from the sandbox.
      if (isRealDir(ownDir)) fs.renameSync(ownDir, tmpOwn)
      else fs.mkdirSync(tmpOwn, { mode: 0o700 })
    },
    workDir,
  )

  // sbxAquaRoot/policies -> policiesDir. A symlink or a file is replaced at
  // once by rename (without following it); a directory (left by the old
  // version or made by the sandbox) has to be moved away first.
  const link = path.join(sbxAquaRoot, 'policies')
  const tmpLink = path.join(workDir, `link-${process.pid}-${Date.now()}`)
  fs.symlinkSync(policiesDir, tmpLink)
  try {
    fs.renameSync(tmpLink, link)
  } catch (e) {
    fs.rmSync(tmpLink, { force: true })
    if (!['EISDIR', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(e.code)) throw e
    replaceWith(link, (t) => fs.symlinkSync(policiesDir, t), workDir)
  }
}

// Whether dest holds what copying the records of src would give, but for own.
function sameRecords(src, dest, own) {
  const records = (root) => {
    const found = new Map()
    const walk = (rel) => {
      if (rel === own) return
      for (const ent of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const p = path.join(rel, ent.name)
        if (ent.isDirectory()) walk(p)
        else if (ent.isFile()) found.set(p, fs.readFileSync(path.join(root, p)))
      }
    }
    if (fs.existsSync(root)) walk('')
    return found
  }
  const [a, b] = [records(src), records(dest)]
  return a.size === b.size && [...a].every(([p, data]) => b.get(p)?.equals(data))
}

function lexists(p) {
  try {
    fs.lstatSync(p)
    return true
  } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
}

function isRealDir(p) {
  try {
    const st = fs.lstatSync(p)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
}

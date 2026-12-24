import fs from 'node:fs'
import path from 'node:path'

// Make every directory from `root` down to `dir` a real directory (not a
// symlink). It follows the live path: use it only where the sandbox cannot
// replace the directories from `root` down to the parent of `dir`. Elsewhere
// under SHARE, use ensureDirAt of lib/replace.mjs.
export function ensureRealDir(root, dir, log = () => {}) {
  const rel = path.relative(root, dir)
  let cur = root
  for (const part of ['', ...rel.split(path.sep).filter(Boolean)]) {
    cur = part ? path.join(cur, part) : cur
    let st
    try {
      st = fs.lstatSync(cur)
    } catch {
      fs.mkdirSync(cur, { mode: 0o700 })
      continue
    }
    if (!st.isDirectory() || st.isSymbolicLink()) {
      log('replacing a non-directory at', cur)
      fs.rmSync(cur, { recursive: true, force: true })
      fs.mkdirSync(cur, { mode: 0o700 })
    }
  }
}

// Copy the regular files and directories of `src` (outside the sandbox) to
// `dest`, a new path the sandbox cannot write.
export function copyRegularFiles(src, dest) {
  ensureRealDir(path.dirname(dest), dest)
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name)
    const d = path.join(dest, ent.name)
    // EXCL: never write through an entry planted at the destination.
    if (ent.isFile()) fs.copyFileSync(s, d, fs.constants.COPYFILE_EXCL)
    else if (ent.isDirectory()) copyRegularFiles(s, d)
    // symlinks and others are not copied
  }
}

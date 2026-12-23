import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// Replace `dest` with a new entry. The parent of `dest` may be writable from
// the sandbox, so build the new entry in `workDir` (not writable from the
// sandbox, on the same volume) and rename it in; move whatever is at `dest`
// (a directory, a file or a symlink) into `workDir` first and remove it
// there. Nothing is ever written or removed through a path the sandbox can
// change.
export function replaceWith(dest, create, workDir) {
  if (!workDir) throw new Error('replaceWith needs a work directory')
  const suffix = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`
  const tmp = path.join(workDir, `new-${suffix}`)
  const old = path.join(workDir, `old-${suffix}`)
  create(tmp)
  let moved = false
  try {
    fs.renameSync(dest, old)
    moved = true
  } catch (e) {
    if (e.code !== 'ENOENT') {
      fs.rmSync(tmp, { recursive: true, force: true })
      throw e
    }
  }
  fs.renameSync(tmp, dest)
  if (moved) fs.rmSync(old, { recursive: true, force: true })
}

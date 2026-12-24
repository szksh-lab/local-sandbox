import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pidAlive } from './zdotdir.mjs'

// The signing socket of each launcher is <dir>/sign-<pid>-<random>.sock, so
// that a later launcher that gets the same pid does not get the same path:
// the processes left by a killed launcher can connect only to the path their
// profile allows, which no later launcher uses. sign-<pid>.sock is the name of
// older versions.

const NAME = /^sign-([0-9]+)(?:-[0-9a-f]{16})?\.sock$/

export function signSockPath({ dir, pid }) {
  return path.join(dir, `sign-${pid}-${crypto.randomBytes(8).toString('hex')}.sock`)
}

// Removes the sockets of launchers that are no longer running: those killed,
// or stopped before the sandbox started. Entries that are not sockets are left
// alone. The sandbox cannot write dir.
export function removeStaleSignSocks({ dir, alive = pidAlive, log = () => {} }) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOENT') return
    log('sign: cannot read', dir, e.message)
    return
  }
  for (const ent of entries) {
    const m = NAME.exec(ent.name)
    if (!m || !ent.isSocket()) continue
    if (alive(Number(m[1]))) continue
    try {
      fs.unlinkSync(path.join(dir, ent.name))
    } catch (e) {
      // Removed by another launcher starting at the same time.
      if (e.code === 'ENOENT') continue
      log('sign: cannot remove', path.join(dir, ent.name), e.message)
    }
  }
}

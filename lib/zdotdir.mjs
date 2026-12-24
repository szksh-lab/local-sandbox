import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// The zsh startup files of the sandbox (ZDOTDIR) are written per launcher, in
// <parent>/<pid>-<random>/, so that a zsh started in one sandbox never reads
// the values (signing socket, organizations, PATH) of another. The random part
// keeps a later launcher that gets the same pid from sharing the directory
// with the processes left by a killed one.

const NAME = /^([0-9]+)-[0-9a-f]{16}$/

// Creates the directory of this launcher and writes .zshenv and .zshrc.
// Throws if the directory exists. The sandbox cannot write under parent.
export function prepareZdotdir({ parent, pid, rc }) {
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  const dir = path.join(parent, `${pid}-${crypto.randomBytes(8).toString('hex')}`)
  fs.mkdirSync(dir, { mode: 0o700 })
  for (const name of ['.zshenv', '.zshrc']) {
    fs.writeFileSync(path.join(dir, name), rc, { mode: 0o644, flag: 'wx' })
  }
  return dir
}

// Removes the directories of launchers that are no longer running: those
// killed, or stopped before the command started. Other entries (the shared
// .zshenv and .zshrc of older versions, files, symlinks) are left alone.
export function removeStaleZdotdirs({ parent, alive = pidAlive, log = () => {} }) {
  let entries
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOENT') return
    log('zdotdir: cannot read', parent, e.message)
    return
  }
  for (const ent of entries) {
    const m = NAME.exec(ent.name)
    if (!m || !ent.isDirectory()) continue
    if (alive(Number(m[1]))) continue
    try {
      fs.rmSync(path.join(parent, ent.name), { recursive: true, force: true })
    } catch (e) {
      log('zdotdir: cannot remove', path.join(parent, ent.name), e.message)
    }
  }
}

// EPERM: the process exists but belongs to another user.
export function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

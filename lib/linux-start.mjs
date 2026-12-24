// Linux: what is needed to start the sandbox (outside the sandbox).
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BWRAP } from './linux-wrap.mjs'
import { pidAlive } from './zdotdir.mjs'

const SOCAT = '/usr/bin/socat'
export const RG = '/usr/bin/rg'
const PACKAGES = new Map([[BWRAP, 'bubblewrap'], [SOCAT, 'socat'], [RG, 'ripgrep']])
const README = 'See "Linux" in README'

// The commands of the install directory (scripts/build.sh).
export function linuxHelpers(srcDir) {
  const at = (name) => path.join(srcDir, 'libexec', name)
  return { applySeccomp: at('apply-seccomp'), outerSession: at('outer-session'), innerSession: at('inner-session'), socatSession: at('socat-session') }
}

function executable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK)
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

// Why the sandbox cannot be started here, or undefined. The last check starts
// a sandbox with what srt's needs: the namespaces of bubblewrap, and in it
// those of the seccomp helper. AppArmor refuses either by default on Ubuntu.
export function startProblem(helpers, { uid = process.getuid(), exists = executable, run = spawnSync } = {}) {
  if (uid === 0) return 'do not run it as root'
  const missing = [...PACKAGES].filter(([p]) => !exists(p))
  if (missing.length > 0) {
    return `${missing.map(([p]) => p).join(', ')} not found. Install ${missing.map(([, name]) => name).join(' ')} with apt. ${README}`
  }
  const helper = Object.values(helpers).find((p) => !exists(p))
  if (helper) return `${helper} is missing. Install the whole archive (see README)`
  const args = ['--new-session', '--die-with-parent', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--unshare-user', '--unshare-ipc', '--cap-drop', 'ALL', '--proc', '/proc', '--', helpers.applySeccomp, '/bin/true']
  const r = run(BWRAP, args, { cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 10_000 })
  if (r.status === 0) return undefined
  const why = r.error?.message ?? ((r.stderr ?? '').trim() || `it ended with ${r.signal ?? r.status}`)
  return `cannot start a sandbox: ${why}\n  By default Ubuntu does not let ${BWRAP} make the namespaces it needs. ${README} for the AppArmor profile to add`
}

// Files of srt: the sockets of its bridge and its CA certificate. A directory
// of its own for each launcher in /tmp, where the paths are short enough for
// sockets, so that a later launcher can tell and remove those of a killed one.
const TMP_NAME = /^local-sandbox-([0-9]+)-[0-9a-f]{16}$/

export function makeTmpDir({ parent = '/tmp', pid = process.pid } = {}) {
  const dir = path.join(parent, `local-sandbox-${pid}-${crypto.randomBytes(8).toString('hex')}`)
  fs.mkdirSync(dir, { mode: 0o700 })
  return dir
}

export function removeStaleTmpDirs({ parent = '/tmp', alive = pidAlive, uid = process.getuid(), log = () => {} } = {}) {
  for (const ent of fs.readdirSync(parent, { withFileTypes: true })) {
    const m = TMP_NAME.exec(ent.name)
    if (!m || !ent.isDirectory() || alive(Number(m[1]))) continue
    const dir = path.join(parent, ent.name)
    try {
      if (fs.lstatSync(dir).uid === uid) fs.rmSync(dir, { recursive: true, force: true })
    } catch (e) {
      log('tmp: cannot remove', dir, e.message)
    }
  }
}

// Whether a descriptor of the launcher is a directory: a process in the sandbox
// could go through it (/proc/self/fd/N/..) to what the mounts hide.
export function directoryFds(fds = [0, 1, 2]) {
  return fds.filter((fd) => {
    try {
      return fs.fstatSync(fd).isDirectory()
    } catch {
      return false
    }
  })
}

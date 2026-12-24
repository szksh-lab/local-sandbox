// The owner record of the launcher's lock (claude-dir.lock), what to tell
// the user when the lock can't be taken, and what to log when a signal stops
// the launcher holding it. The record is never used to take or wait for the
// lock: only to tell whether the lock was left behind.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const OWNER_FILE = 'owner.json'
const PS_TIMEOUT_MS = 5_000
const MAX_PID = 2147483647

function runFile(file, args, opts) {
  return new Promise((resolve) => {
    execFile(file, args, { ...opts, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ error, stdout, stderr }))
  })
}

// The start time of a process as ps prints it: a string, null when there is
// no such process, or undefined when it can't be told. ps exits with 1 for
// its own errors too ("process id too large"), with a message on stderr.
// /bin/ps with a fixed env, not from PATH: a ps put in a directory of PATH
// the sandbox can write would run outside. TZ and the locale change the
// output: fix them, so that every launcher prints the same start time.
export async function processStart(pid, { run = runFile } = {}) {
  const r = await run('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
    env: { PATH: '/usr/bin:/bin', TZ: 'UTC', LC_ALL: 'C' },
    timeout: PS_TIMEOUT_MS,
  })
  const stdout = (r.stdout ?? '').trim()
  const stderr = (r.stderr ?? '').trim()
  if (!r.error) return stdout === '' ? undefined : stdout
  if (r.error.code === 1 && stdout === '' && stderr === '' && !r.error.killed) return null
  return undefined
}

export function ownerRecord({ pid, start, takenAt }) {
  return JSON.stringify(start === undefined ? { pid, takenAt } : { pid, start, takenAt })
}

export function parseOwner(text) {
  if (typeof text !== 'string') return undefined
  let v
  try {
    v = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!v || typeof v !== 'object') return undefined
  const { pid, start, takenAt } = v
  if (!Number.isInteger(pid) || pid < 1 || pid > MAX_PID) return undefined
  if (!Number.isSafeInteger(takenAt) || takenAt < 0) return undefined
  try {
    new Date(takenAt).toISOString()
  } catch {
    return undefined
  }
  if (start !== undefined && (typeof start !== 'string' || start === '')) return undefined
  return { pid, start, takenAt }
}

// 'gone', 'running' or 'unknown'. A pid with another start time than the
// record's was reused: the owner is gone. Only equality is compared, not the
// clock, so a clock change doesn't turn a live owner into a gone one.
export async function ownerState(owner, { kill, startOf }) {
  try {
    kill(owner.pid, 0)
  } catch (e) {
    if (e?.code === 'ESRCH') return 'gone'
    if (e?.code !== 'EPERM') return 'unknown'
  }
  if (owner.start === undefined) return 'unknown'
  const start = await startOf(owner.pid)
  if (start === null) return 'gone'
  if (start === undefined) return 'unknown'
  return start === owner.start ? 'running' : 'gone'
}

// Quote one word for a POSIX shell (as the launcher's shq).
function shq(s) {
  return `'${String(s).replaceAll("'", "'\\''")}'`
}

// owner and state are undefined when the lock has no (readable) record, or
// when it changed while it was judged.
export function lockTimeoutMessage(lock, owner, state) {
  if (owner === undefined || state === undefined) return `cannot take the lock ${lock}; remove it if no launcher is running`
  const time = new Date(owner.takenAt).toISOString()
  switch (state) {
    case 'gone':
      return `cannot take the lock ${lock}: the launcher that took it at ${time} (pid ${owner.pid}) is no longer running; remove the lock: rm -r ${shq(lock)}`
    case 'running':
      return `cannot take the lock ${lock}: the launcher that took it at ${time} (pid ${owner.pid}) is still running; remove the lock only after it stops`
    default:
      return `cannot take the lock ${lock} (taken at ${time} by pid ${owner.pid}); remove it if no launcher is running: rm -r ${shq(lock)}`
  }
}

function readOwnerText(lock) {
  try {
    return fs.readFileSync(path.join(lock, OWNER_FILE), 'utf8')
  } catch {
    return undefined
  }
}

function statIno(lock) {
  try {
    return fs.lstatSync(lock).ino
  } catch {
    return undefined
  }
}

// The message when the lock can't be taken, and whether the lock changed
// while it was judged: removed, or taken again (another dir, or another
// record, even if there was none). If it changed, the owner judged isn't the
// holder now: say nothing about it, or a held lock could be called left
// behind. A lock left behind never changes until someone removes it, so a
// changed lock could have been taken (see withLockRetryOnChange).
export async function describeLock(lock, { readOwner = readOwnerText, inoOf = statIno, kill = process.kill, startOf = processStart } = {}) {
  const ino = inoOf(lock)
  if (ino === undefined) return { message: lockTimeoutMessage(lock), changed: true }
  const text = readOwner(lock)
  const owner = parseOwner(text)
  const state = owner === undefined ? undefined : await ownerState(owner, { kill, startOf })
  if (inoOf(lock) !== ino || readOwner(lock) !== text) return { message: lockTimeoutMessage(lock), changed: true }
  return { message: lockTimeoutMessage(lock, owner, state), changed: false }
}

// What to log, after removing the lock, when a signal stops the launcher
// holding it: [heading, error] pairs, in order. failed: whether the work
// threw, since it may throw undefined (see withLock of lock.mjs).
export function lockErrorsOnSignal({ error, rmError, failed }) {
  if (failed && rmError !== undefined) {
    return [...(error !== undefined ? [['error in the lock:', error]] : []), ['cannot remove the lock:', rmError]]
  }
  const e = error ?? rmError
  return e === undefined ? [] : [['error in the lock:', e]]
}

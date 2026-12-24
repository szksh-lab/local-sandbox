// The launcher's lock (claude-dir.lock): withLockRetryOnChange of lock.mjs
// with the owner record and the messages of lock-owner.mjs, and what the
// launcher writes to stderr and its log about the lock. Apart from the
// launcher, so that this can be tested without starting it.
import fs from 'node:fs'
import path from 'node:path'
import { withLockRetryOnChange } from './lock.mjs'
import { OWNER_FILE, describeLock, lockErrorsOnSignal, ownerRecord } from './lock-owner.mjs'

// The lock of the launcher's work on CLAUDE_DIR and the rest of SHARE.
// fn runs synchronously; see withLock of lock.mjs. The lock holds a record
// of its owner (ownStart: the start time of this process, from
// processStart), only to tell the user whether a lock that can't be taken
// was left behind (see describeLock). If the lock changed while it was
// judged after waiting, it is tried once more (see withLockRetryOnChange).
//   log: the launcher's log (synchronous)
//   writeStderr: writes a string to stderr
//   describeError: an error as the launcher logs it
//   timeoutMs: undefined for the default of withLock
//   judge: describeLock, replaced only by the tests
export function withClaudeDirLock(lock, fn, { ownStart, signals, log, writeStderr, describeError, timeoutMs, judge = describeLock }) {
  // The signal wins over an error of the work in the lock: the user asked to
  // stop. The errors go to the log only.
  const beforeSignalExit = async (sig, outcome) => {
    log('received', sig, 'while holding the lock; stopping after removing it')
    for (const [heading, error] of lockErrorsOnSignal(outcome)) log(heading, describeError(error))
  }
  // Both the work in the lock and removing the lock failed: the work's error
  // is thrown after this, so this one is reported here.
  const reportRemoveError = async (rmError) => {
    writeStderr(`sandbox: cannot remove the lock ${lock}: ${rmError?.message ?? String(rmError)}\n`)
    log('cannot remove the lock:', describeError(rmError))
  }
  return withLockRetryOnChange(
    lock,
    fn,
    {
      signals,
      timeoutMs,
      onTaken: () => {
        try {
          fs.writeFileSync(path.join(lock, OWNER_FILE), ownerRecord({ pid: process.pid, start: ownStart, takenAt: Date.now() }))
        } catch (e) {
          log('cannot write the owner of the lock:', e.message)
        }
      },
      beforeRemove: () => fs.rmSync(path.join(lock, OWNER_FILE), { force: true }),
      onSignal: beforeSignalExit,
      onRemoveError: reportRemoveError,
    },
    {
      judge,
      onRetaken: () => log('took the lock again: it changed while it was judged after waiting'),
    },
  )
}

// A lock taken by creating a directory, holding off signals while it is held.
import fs from 'node:fs'
import { deferSignals, exitBySignal } from './signals.mjs'

// How often to retry while another process holds the lock.
const RETRY_MS = 100

// Thrown when the lock cannot be taken in time. Nothing has been run and the
// lock (another's) is left as it is. lock: the path, for a message of the
// caller's own (e.g. about the lock's owner).
export class LockTimeoutError extends Error {
  constructor(lock) {
    super(`cannot take the lock ${lock}; remove it if no launcher is running`)
    this.name = 'LockTimeoutError'
    this.lock = lock
  }
}

// Takes the lock (the directory lock), runs fn (synchronous) holding it, and
// removes it. Returns fn's value, or throws fn's error. onTaken() runs right
// after taking it, before fn, as a part of fn (its error is fn's).
// beforeRemove() runs right before removing it, as a part of removing it (its
// error is removing the lock's, and the lock is left then). Both synchronous.
//
// While holding the lock, a signal of signals stops the process only after fn
// has finished and the lock is removed: the lock would stay otherwise, and
// every later start would wait for it and fail. Then onSignal(sig, { error,
// rmError, failed }) is awaited (error: fn's, rmError: removing the lock's,
// failed: whether fn threw, since fn may throw undefined) and the process
// stops by sig; withLock never returns. The caller must have no
// handler of these signals meanwhile, or the process goes on.
//
// Not while waiting: Atomics.wait blocks the handlers, so Ctrl+C would wait
// too, and no lock is held yet.
//
// If only removing the lock fails, its error is thrown. If both fn and
// removing the lock fail, neither error may hide the other:
// onRemoveError(rmError) is awaited, and then fn's error is thrown.
export async function withLock(lock, fn, { signals, timeoutMs = 30_000, onTaken = () => {}, beforeRemove = () => {}, onSignal = async () => {}, onRemoveError = async () => {} }) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      fs.mkdirSync(lock)
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (Date.now() > deadline) throw new LockTimeoutError(lock)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS)
    }
  }
  const release = deferSignals(signals)
  let outcome
  try {
    onTaken()
    outcome = { value: fn() }
  } catch (e) {
    outcome = { error: e }
  } finally {
    let rmError
    try {
      beforeRemove()
      fs.rmdirSync(lock)
    } catch (e) {
      rmError = e
    }
    const sig = await release()
    if (sig) {
      await onSignal(sig, { error: outcome.error, rmError, failed: 'error' in outcome })
      exitBySignal(sig)
    }
    if (rmError !== undefined) {
      if (!('error' in outcome)) throw rmError
      await onRemoveError(rmError)
    }
  }
  if ('error' in outcome) throw outcome.error
  return outcome.value
}

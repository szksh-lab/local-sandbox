// A lock taken by creating a directory, holding off signals while it is held.
import fs from 'node:fs'
import { deferSignals, exitBySignal } from './signals.mjs'

// How often to retry while another process holds the lock.
const RETRY_MS = 100

// Thrown when the lock cannot be taken in time. Nothing has been run and the
// lock (another's) is left as it is. lock: the path, for a message of the
// caller's own (e.g. about the lock's owner). message: that message, if
// already made (withLockRetryOnChange).
export class LockTimeoutError extends Error {
  constructor(lock, message = `cannot take the lock ${lock}; remove it if no launcher is running`) {
    super(message)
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
// A negative timeoutMs tries once, without waiting.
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

// withLock, but when the lock can't be taken in time, judge(lock) (async)
// tells { message, changed }: changed if the lock was removed or taken again
// while it was judged. A lock left behind never changes until someone
// removes it, so a changed lock could have been taken: try once more, at
// once, without waiting. onRetaken() runs after onTaken() when that try takes
// it (a part of onTaken). If the lock still can't be taken, judge again and
// give up whatever it says: the lock is busy, and trying on and on could go
// on for ever. Gives up with LockTimeoutError of judge's message, so that the
// lock is judged once when it didn't change.
export async function withLockRetryOnChange(lock, fn, opts, { judge, onRetaken = () => {} }) {
  const { onTaken = () => {} } = opts
  for (let retry = false; ; retry = true) {
    const o = retry
      ? {
          ...opts,
          timeoutMs: -1,
          onTaken: () => {
            onTaken()
            onRetaken()
          },
        }
      : opts
    try {
      return await withLock(lock, fn, o)
    } catch (e) {
      if (!(e instanceof LockTimeoutError)) throw e
      const { message, changed } = await judge(lock)
      if (retry || !changed) throw new LockTimeoutError(lock, message)
    }
  }
}

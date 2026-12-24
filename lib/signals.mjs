// Deferring signals over synchronous code, so that it finishes (and removes
// what it holds) before the process stops.
import os from 'node:os'

// Handles signals from now on, remembering the first one received, instead of
// stopping at once. Returns release(), which removes the handlers and
// resolves to the first signal received, or undefined.
//
// A signal that comes while synchronous code runs reaches the handlers only
// in libuv's poll phase. When that code started in a poll callback (after an
// awaited I/O or child process), the first immediate runs in the same loop
// iteration, before the next poll, so release() waits for two: a poll always
// comes between them. Removing the handlers earlier loses the signal, and the
// process goes on as if none had come.
export function deferSignals(signals) {
  let received
  const onSignal = (sig) => {
    received ??= sig
  }
  for (const sig of signals) process.on(sig, onSignal)
  return async () => {
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    for (const sig of signals) process.off(sig, onSignal)
    return received
  }
}

// Stops the process by sig as its default action does (128 + its number to
// the shell). Call it only when no handler of sig is left, or the process
// goes on.
export function exitBySignal(sig) {
  process.kill(process.pid, sig)
  process.exit(128 + (os.constants.signals[sig] ?? 1))
}

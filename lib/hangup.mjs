// Ends the command when the launcher's terminal is gone (the tab closed, ssh
// dropped), even if the command ignores SIGHUP. The terminal may be gone
// only when something says so: the launcher got SIGHUP, the output to the
// terminal failed, or the terminal input ended. Each of these asks probe()
// whether the terminal is really gone: SIGHUP alone (kill -HUP) ends
// nothing. Without pty mode, the launcher also checks every few seconds
// (poll), for a command that writes nothing after a hang-up the launcher got
// no SIGHUP for (a job disowned with &! or disown).
//
// Each check is logged with what started it and its result (gone, alive, or
// why it could not tell), so that the log tells which check missed a closed
// terminal. Checks that may repeat as long as the terminal is there (every
// few seconds, and on output that keeps failing) are logged only when the
// result differs from the last one for the same trigger.

// The triggers given to check({ why }).
export const WHY_SIGHUP = 'SIGHUP'
export const WHY_INPUT_END = 'end of the terminal input'
export const WHY_INPUT_ERROR = 'terminal input error'
export const WHY_OUTPUT_FAILED = 'output to the terminal failed'

export class HangupWatch {
  #probe
  #kill
  #log
  #setTimeout
  #clearTimeout
  #termAfterMs
  #killAfterMs
  #retryMs
  #retries
  #detected = false
  #stopped = false
  #probing = false
  #pending = false
  // The triggers that came during a probe, for the check after it, and
  // whether SIGHUP was one of them.
  #pendingWhy = new Set()
  #pendingHup = false
  // From the check for SIGHUP until its retries are over: every check
  // started then is logged.
  #chain = false
  // The last result of the triggers logged only when it changes.
  #last = new Map()
  #pollWhy
  // Whether the launcher got SIGHUP (and passed it to the command) since the
  // last check that found the terminal alive.
  #hup = false
  #retryLeft = 0
  #retryTimer
  #pollTimer
  #timers = []

  // probe: async () => ({ state: 'gone' | 'alive' | 'unknown', reason }).
  // kill: (signal) => void, signals the command's process group.
  constructor({
    probe,
    kill,
    log = () => {},
    setTimeout: st = setTimeout,
    clearTimeout: ct = clearTimeout,
    termAfterMs = 2000,
    killAfterMs = 3000,
    retryMs = 1000,
    retries = 5,
  }) {
    this.#probe = probe
    this.#kill = kill
    this.#log = log
    this.#setTimeout = st
    this.#clearTimeout = ct
    this.#termAfterMs = termAfterMs
    this.#killAfterMs = killAfterMs
    this.#retryMs = retryMs
    this.#retries = retries
  }

  // Whether the terminal was found gone.
  get detected() {
    return this.#detected
  }

  // hup: called for SIGHUP, which the launcher already passed to the command.
  // retry: if the terminal is not found gone, check again a few times
  // (SIGHUP may come before the terminal is gone).
  // why: what started the check, for the log.
  check({ retry = false, hup = false, why = hup ? WHY_SIGHUP : 'check' } = {}) {
    if (this.#detected || this.#stopped) return
    if (hup) this.#hup = true
    if (retry) this.#retryLeft = this.#retries
    if (this.#probing) {
      // Check again once the running probe is done: the trigger is not lost.
      this.#pending = true
      this.#pendingWhy.add(why)
      if (hup) this.#pendingHup = true
      return
    }
    this.#clearRetry()
    if (hup) this.#chain = true
    this.#run({ why: [why] })
  }

  // Checks every intervalMs with probe, which may look at fewer descriptors
  // than the probe given to the constructor. A tick is skipped while a probe
  // runs or a retry after SIGHUP waits: those look at every terminal, and
  // a tick then would start a second chain of retries.
  poll(intervalMs, probe) {
    if (this.#detected || this.#stopped || this.#pollTimer !== undefined) return
    this.#pollWhy = `every ${intervalMs / 1000}s`
    // The ticks are not logged while the terminal is there.
    this.#last.set(this.#pollWhy, 'alive')
    const tick = () => {
      this.#pollTimer = this.#setTimeout(() => {
        this.#pollTimer = undefined
        if (this.#detected || this.#stopped) return
        if (!this.#probing && this.#retryTimer === undefined) this.#run({ probe, why: [this.#pollWhy] })
        tick()
      }, intervalMs)
    }
    tick()
  }

  // The command ended: nothing more is sent, and a probe still running is
  // ignored when it returns.
  stop() {
    this.#stopped = true
    this.#chain = false
    this.#clearRetry()
    this.#clearPoll()
    for (const t of this.#timers) this.#clearTimeout(t)
    this.#timers = []
  }

  async #run({ probe = this.#probe, why }) {
    this.#probing = true
    // Logged whatever the result: a check of the SIGHUP chain.
    const always = this.#chain
    let result
    try {
      result = await probe()
    } catch (e) {
      result = { state: 'unknown', reason: e.message }
    }
    this.#probing = false
    if (this.#detected) return
    // After stop() the result is only logged: the command has ended.
    this.#logResult(why, result, always)
    if (this.#stopped) return
    if (result.state === 'gone') {
      this.#gone()
      return
    }
    if (this.#pending) {
      const pendingWhy = [...this.#pendingWhy]
      if (this.#pendingHup) this.#chain = true
      this.#pending = false
      this.#pendingWhy.clear()
      this.#pendingHup = false
      this.#run({ why: pendingWhy })
      return
    }
    if (this.#retryLeft > 0) {
      this.#retryLeft--
      this.#retryTimer = this.#setTimeout(() => {
        this.#retryTimer = undefined
        if (this.#stopped || this.#detected || this.#probing) return
        this.#run({ why: [`${WHY_SIGHUP}, retry ${this.#retries - this.#retryLeft}/${this.#retries}`] })
      }, this.#retryMs)
      return
    }
    // The terminal is there: a SIGHUP so far was not a hang-up.
    this.#hup = false
    this.#chain = false
  }

  // A result that is not "gone" of a check started only by triggers that
  // may repeat (polling, failed output) is logged only when it differs from
  // the last one of one of them.
  #logResult(why, { state, reason }, always) {
    const text = state === 'gone' ? 'gone' : state === 'alive' ? 'alive' : `cannot tell: ${reason}`
    const repeating = why.every((w) => w === this.#pollWhy || w === WHY_OUTPUT_FAILED)
    let changed = !repeating
    for (const w of why) {
      if (w !== this.#pollWhy && w !== WHY_OUTPUT_FAILED) continue
      if (this.#last.get(w) !== text) changed = true
      this.#last.set(w, text)
    }
    if (state === 'gone' || always || changed) this.#log(`hangup: check (${why.join(', ')}): ${text}`)
  }

  #gone() {
    this.#detected = true
    this.#chain = false
    this.#clearRetry()
    this.#clearPoll()
    this.#log('hangup: the terminal is gone; ending the command')
    if (!this.#hup) {
      this.#log('hangup: SIGHUP to the command')
      this.#kill('SIGHUP')
      this.#kill('SIGCONT')
    }
    this.#timers.push(
      this.#setTimeout(() => {
        this.#log('hangup: SIGTERM to the command')
        this.#kill('SIGTERM')
        this.#kill('SIGCONT')
        this.#timers.push(
          this.#setTimeout(() => {
            this.#log('hangup: SIGKILL to the command')
            this.#kill('SIGKILL')
          }, this.#killAfterMs),
        )
      }, this.#termAfterMs),
    )
  }

  #clearPoll() {
    if (this.#pollTimer === undefined) return
    this.#clearTimeout(this.#pollTimer)
    this.#pollTimer = undefined
  }

  #clearRetry() {
    if (this.#retryTimer === undefined) return
    this.#clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
  }
}

// Whether the launcher passes a SIGHUP it got to the command. Not after the
// terminal was found gone: the command already got one, and a second one
// makes some programs give up their cleanup (vim: "Double signal").
export function passHup(watch) {
  return !watch?.detected
}

// Whether the launcher checks its terminal every few seconds: without pty
// mode (in pty mode the end of the terminal input tells), when stdout or
// stderr is a terminal, and not for nohup. When only stdin is a terminal
// (sbx cmd > log 2>&1 &!), the command keeps running after the tab is
// closed, as outside the sandbox.
export function pollsTerminal({ ptyMode, nohup, stdoutTTY, stderrTTY }) {
  return !ptyMode && !nohup && Boolean(stdoutTTY || stderrTTY)
}

// Without pty mode, Ctrl-Z stops the command by SIGSTOP (launcher.mjs): it
// cannot set the terminal back as it would on SIGTSTP. If it left auto-wrap
// off (ESC[?7l) or the cursor hidden (ESC[?25l), the outer shell would run
// so until the command goes on. The launcher turns them back on before it
// stops, and off again when it goes on in the foreground (fg), from what the
// filter of each output pty passed (term-filter.mjs).

const MODES = ['wrap', 'cursor']
const ON = { wrap: '\x1b[?7h', cursor: '\x1b[?25h' }
const OFF = { wrap: '\x1b[?7l', cursor: '\x1b[?25l' }
const NAMES = { wrap: 'auto-wrap', cursor: 'cursor' }

// Whether the filter has `mode` off (auto-wrap off, the cursor hidden), and
// how many of its sequences passed.
const isOff = (filter, mode) => (mode === 'wrap' ? filter.autoWrapOff : filter.cursorHidden)
const seqOf = (filter, mode) => (mode === 'wrap' ? filter.wrapSeq : filter.cursorSeq)

// The bytes that turn `modes` on (or off), in a fixed order.
export function sequence(modes, on) {
  return MODES.filter((m) => modes.includes(m))
    .map((m) => (on ? ON : OFF)[m])
    .join('')
}

const names = (modes) => modes.map((m) => NAMES[m]).join(', ')

export class SuspendModes {
  #outPtys
  #log
  #timeoutMs
  // Per output pty: the modes turned back on and not off again yet, each
  // with the filter's count of its sequences then. A new sequence of the
  // mode means the command set it itself: it is not turned off again.
  #restored = new Map()

  // `outPtys`: [{ fd, relay, filter }] (launcher.mjs).
  constructor({ outPtys, log = () => {}, timeoutMs = 1000 }) {
    this.#outPtys = outPtys
    this.#log = log
    this.#timeoutMs = timeoutMs
  }

  // The launcher is about to stop: the output is held until resume(), and in
  // the foreground the modes the command left off are turned on. Waits for
  // the writes at most timeoutMs. In the background nothing is written: the
  // modes turned on before stay recorded. `foreground` may be a Promise: the
  // output is held before it is waited for.
  async stop({ foreground }) {
    for (const o of this.#ptys()) o.relay.hold()
    const fg = await foreground
    const writes = []
    for (const o of this.#ptys()) {
      const restored = this.#current(o)
      if (!fg) continue
      const modes = MODES.filter((m) => isOff(o.filter, m) && !restored.has(m))
      if (modes.length === 0) continue
      for (const m of modes) restored.set(m, seqOf(o.filter, m))
      writes.push(this.#write(o, modes, true))
    }
    if (writes.length === 0) return
    let timer
    await Promise.race([Promise.all(writes), new Promise((resolve) => (timer = setTimeout(resolve, this.#timeoutMs)))])
    clearTimeout(timer)
  }

  // The launcher goes on: in the foreground the modes turned on by stop() are
  // turned off again, then the output held is written. The writes are not
  // waited for: they come before the output, in the order of the stream.
  resume({ foreground }) {
    for (const o of this.#ptys()) {
      const restored = this.#current(o)
      if (foreground && restored.size > 0) {
        const modes = MODES.filter((m) => restored.has(m))
        restored.clear()
        this.#write(o, modes, false)
      }
      o.relay.release()
    }
  }

  // The command has ended: the output held is written, and nothing is
  // turned off again.
  finish() {
    for (const o of this.#ptys()) o.relay.release()
    this.#restored.clear()
  }

  * #ptys() {
    for (const o of this.#outPtys) if (o.relay && o.filter) yield o
  }

  // The modes still turned on by the launcher: those the command set since
  // are dropped.
  #current(o) {
    let restored = this.#restored.get(o)
    if (!restored) {
      restored = new Map()
      this.#restored.set(o, restored)
    }
    for (const [m, seq] of restored) if (seqOf(o.filter, m) !== seq) restored.delete(m)
    return restored
  }

  async #write(o, modes, on) {
    const err = await o.relay.writeRaw(Buffer.from(sequence(modes, on)))
    const what = on ? 'turned on before stopping' : 'turned off again on going on'
    this.#log(`output pty of fd ${o.fd}: ${names(modes)} ${err ? `could not be ${what}: ${err.message}` : what}`)
  }
}

// The order of the work on SIGTSTP and SIGCONT (launcher.mjs). stop() and
// resume() of SuspendModes are async: they run one at a time, in the order
// the signals came.
// - A SIGTSTP while a stop is not done preparing is ignored: Ctrl-Z twice
//   stops once, and one fg goes on.
// - If the command is continued while a stop prepares (SIGCONT, a signal
//   passed on with SIGCONT, a lost terminal), the launcher does not stop.
// - If the command has ended, nothing stops and nothing is turned off again.
export class SuspendControl {
  #modes
  #hasOutput
  #ended
  #foreground
  #stopGroup
  #stopSelf
  #log
  #queue = Promise.resolve()
  #stopPending = false
  #continued = false

  // `hasOutput()`: whether there are output ptys. `ended()`: whether the
  // launcher saw the command end. `foreground()`: a Promise of whether the
  // launcher is in the foreground. `stopGroup()`: SIGSTOP to the command's
  // group. `stopSelf()`: SIGSTOP to the launcher.
  constructor({ modes, hasOutput, ended, foreground, stopGroup, stopSelf, log = () => {} }) {
    this.#modes = modes
    this.#hasOutput = hasOutput
    this.#ended = ended
    this.#foreground = foreground
    this.#stopGroup = stopGroup
    this.#stopSelf = stopSelf
    this.#log = log
  }

  // The launcher sends SIGCONT to the command's group.
  continued() {
    this.#continued = true
  }

  onStop() {
    this.#stopGroup()
    if (!this.#hasOutput() || this.#ended()) {
      this.#stopSelf()
      return
    }
    // The command was stopped again just now: a continue before it no longer
    // counts, and the stop being prepared stops the launcher.
    this.#continued = false
    if (this.#stopPending) return
    this.#stopPending = true
    this.#enqueue(async () => {
      try {
        // The output is held at once, while the foreground is checked.
        await this.#modes.stop({ foreground: this.#foreground() })
      } finally {
        this.#stopPending = false
      }
      if (this.#ended()) return
      if (this.#continued) {
        await this.#resume()
        return
      }
      this.#stopSelf()
      // SIGCONT queues the resume.
    })
  }

  onContinue() {
    // The stop being prepared goes on instead of stopping (continued()).
    if (this.#stopPending) return
    this.#enqueue(() => this.#resume())
  }

  // The command has ended: waits for the work queued, then writes the output
  // held.
  async finish() {
    await this.#queue
    this.#modes.finish()
  }

  async #resume() {
    if (this.#ended()) return
    const foreground = await this.#foreground()
    if (this.#ended()) return
    this.#modes.resume({ foreground })
  }

  #enqueue(fn) {
    this.#queue = this.#queue.then(fn).catch((e) => this.#log('suspend:', e.stack ?? e.message))
    return this.#queue
  }
}

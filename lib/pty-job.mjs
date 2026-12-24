// Job control of the command in pty mode (outside the sandbox).
//
// The command runs under libexec/pty-session (lib/pty-session.c), the leader
// of the pty's session, in a process group of its own. pty-session tells on
// its fd 4 when the command stops and continues. When the command stops
// (Ctrl-Z), the launcher stops too, so that the outer shell gets the terminal
// back, and when the launcher continues (fg / bg) it continues the command.
import { execFile } from 'node:child_process'
import os from 'node:os'
import { createInterface } from 'node:readline'

// While the launcher is in the background, how often it checks whether it is
// in the foreground again: the shell's fg sends no SIGCONT to a running job.
export const WATCH_MS = 500

// The signal of `kill -STOP` (17 on macOS). Ctrl-Z stops by SIGTSTP.
const SIGSTOP = os.constants.signals.SIGSTOP

// Waits for libuv's poll phase. After the launcher was stopped and continued,
// node runs the timers that expired meanwhile before the poll phase, where
// SIGCONT and the lines of pty-session come: those are seen only after this
// (as in deferSignals of signals.mjs).
async function afterPoll() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

// Whether the process pid is stopped, by /bin/ps: true or false, or undefined
// if it cannot tell (ps failed, took over a second, or the process is gone).
// macOS's waitpid may not tell pty-session that the command was continued
// (kill -CONT from another terminal): its state tells.
export function processStopped(pid) {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeout: 1000 }, (err, stdout) => {
      const state = err ? '' : stdout.trim()
      resolve(state === '' ? undefined : state.startsWith('T'))
    })
  })
}

// The line protocol of pty-session.
export function parseEvent(line) {
  const m = /^(pid|stop) ([0-9]+)$/.exec(line)
  if (m) return { type: m[1], value: Number(m[2]) }
  if (line === 'cont') return { type: 'cont' }
  return undefined
}

export class PtyJob {
  #relay
  #isForeground
  #kill
  #stopSelf
  #isStopped
  #log
  #helperPid
  #cmdPid
  #stopped = false
  #ended = false
  #helperGone = false
  // Changes whenever the command or the launcher may have stopped or
  // continued: a stop of the launcher decided before a change is dropped.
  #generation = 0
  // The number of stop lines: only the drain of the last stop decides.
  #stopCount = 0
  // The number of calls of reconcile(): changes when the launcher continued
  // (SIGCONT) or came to the foreground, not when only the command continued.
  #continueCount = 0
  #pending = []
  // The number of #onStop() preparing to stop the launcher (see signal()).
  #stopping = 0
  #watch
  #events

  // relay: the Relay of the pty. isForeground(): whether the launcher is in
  // the foreground of the user's terminal. kill(pid, sig): process.kill,
  // ignoring a process already gone. stopSelf(): stops the launcher's process
  // group (returns when it continues, or at once if it cannot stop).
  // isStopped(pid): whether the process is stopped, as processStopped.
  constructor({ relay, isForeground, kill, stopSelf, isStopped = async () => undefined, log = () => {} }) {
    this.#relay = relay
    this.#isForeground = isForeground
    this.#kill = kill
    this.#stopSelf = stopSelf
    this.#isStopped = isStopped
    this.#log = log
  }

  // The pid of the command (and of its process group), once pty-session told it.
  get commandPid() {
    return this.#cmdPid
  }

  // Reads the events of pty-session (helper: the spawned process, its fd 4 a
  // pipe). Resolves when the pipe closes.
  attach(helper, events) {
    this.#helperPid = helper.pid
    helper.on('exit', () => {
      this.#helperGone = true
    })
    this.#events = new Promise((resolve) => {
      const rl = createInterface({ input: events })
      rl.on('line', (line) => this.#onLine(line))
      rl.on('close', resolve)
      events.on('error', (e) => this.#log('pty-session: events:', e.message))
    })
    return this.#events
  }

  // Sends sig to the command's process group, then SIGCONT, so that it works
  // on a stopped group too. Before the command's pid is known, the signal is
  // kept and sent when it is (or to pty-session's group if it ends first).
  // Nothing after end(): the group ids may belong to other groups by then.
  //
  // While the launcher prepares to stop (the command stopped, and the output
  // is drained), the user's terminal is no longer raw: a Ctrl-C or Ctrl-\
  // typed then signals the launcher. They are dropped while the command is
  // still stopped, so that Ctrl-Z followed by Ctrl-C does not end it (outside
  // the sandbox, that Ctrl-C goes to the outer shell).
  signal(sig) {
    if (this.#ended) return
    if (this.#stopping > 0 && this.#stopped && (sig === 'SIGINT' || sig === 'SIGQUIT')) {
      this.#log(`pty-job: ${sig} while the launcher is stopping, not passed`)
      return
    }
    if (this.#cmdPid === undefined) {
      if (this.#helperGone) {
        if (this.#helperPid !== undefined) this.#kill(-this.#helperPid, sig)
        return
      }
      this.#pending.push(sig)
      return
    }
    this.#kill(-this.#cmdPid, sig)
    this.#continueCommand()
  }

  // The launcher continued (SIGCONT), or may have changed foreground: relay
  // the input in the foreground, hold it in the background, and continue the
  // command if it is stopped. The same result however often it is called.
  reconcile() {
    this.#continueCount++
    this.#reconcile({ continueStopped: true })
  }

  #reconcile({ continueStopped }) {
    this.#generation++
    if (this.#ended) return
    if (this.#isForeground()) {
      this.#relay.resume()
      this.#stopWatch()
    } else {
      this.#relay.suspend()
      this.#startWatch()
    }
    if (continueStopped && this.#stopped) this.#continueCommand()
  }

  // The command ended: no more stopping, watching or signals before the pid.
  end() {
    this.#ended = true
    this.#stopWatch()
    for (const sig of this.#pending.splice(0)) {
      if (this.#helperPid !== undefined) this.#kill(-this.#helperPid, sig)
    }
  }

  // Ends what is left in the command's group and in pty-session's.
  killAll() {
    if (this.#cmdPid !== undefined) this.#kill(-this.#cmdPid, 'SIGKILL')
    if (this.#helperPid !== undefined) this.#kill(-this.#helperPid, 'SIGKILL')
  }

  #onLine(line) {
    const ev = parseEvent(line)
    if (ev === undefined) {
      this.#log('pty-session: unknown event:', line)
      return
    }
    if (ev.type === 'pid') {
      if (this.#cmdPid !== undefined) return
      this.#cmdPid = ev.value
      for (const sig of this.#pending.splice(0)) this.signal(sig)
      return
    }
    this.#generation++
    if (ev.type === 'cont') {
      this.#stopped = false
      return
    }
    this.#stopped = true
    this.#stopCount++
    this.#log('pty-session: the command stopped by signal', ev.value)
    this.#onStop(ev.value).catch((e) => this.#log('pty-job: stop:', e.message))
  }

  async #onStop(signal) {
    const generation = this.#generation
    const stopCount = this.#stopCount
    let continued
    // Until the launcher stops itself: signals that come while it is stopped
    // (kill -INT %1) are passed after it continues, as before.
    this.#stopping++
    try {
      // Keys typed from now on stay in the terminal, for the outer shell.
      this.#relay.suspend()
      // What the command wrote before it stopped reaches the terminal first.
      await this.#relay.drain()
      // The signals that came while draining are handled here, still dropped.
      await afterPoll()
      continued = this.#continuedSince(generation, stopCount)
      if (continued === undefined) return
      if (!continued) {
        // macOS may not have told a continue from another terminal (kill
        // -CONT): the launcher would stop with the command running, its
        // output held until fg. Continue the rest of the group too, as fg
        // would (the reconcile() below: the command is still taken as stopped).
        const stopped = await this.#isStopped(this.#cmdPid)
        continued = this.#continuedSince(generation, stopCount)
        if (continued === undefined) return
        if (!continued && stopped === false) {
          this.#log('pty-job: the command was continued: the launcher does not stop')
          continued = true
        }
      }
    } finally {
      this.#stopping--
    }
    if (continued) {
      // Go on from the state now.
      this.reconcile()
      return
    }
    this.#log('pty-job: stop the launcher')
    const beforeStop = this.#generation
    const continueCount = this.#continueCount
    this.#stopSelf()
    // Continued (fg / bg), or not stopped at all (an orphaned process group).
    await afterPoll()
    // The launcher could not stop (no SIGCONT came), and the command was
    // continued and stopped again meanwhile: the drain of that stop decides,
    // as while draining. After fg / bg the command continues instead.
    if (continueCount === this.#continueCount && stopCount !== this.#stopCount) {
      this.#log('pty-job: a newer stop came after the launcher tried to stop: leave it to that')
      return
    }
    if (signal === SIGSTOP && this.#generation === beforeStop && this.#stopped) {
      // The launcher could not stop: no SIGCONT came. A command stopped by
      // SIGSTOP (kill -STOP from another terminal) stays stopped until it
      // gets SIGCONT, as an orphaned process group outside the sandbox. Ctrl-Z
      // (SIGTSTP) is undone instead: it would leave a stop nobody can undo
      // from this terminal. If the SIGCONT of the launcher only comes later,
      // its reconcile() continues the command then.
      this.#log('pty-job: the launcher did not stop: leave the command stopped by SIGSTOP')
      this.#reconcile({ continueStopped: false })
      return
    }
    this.reconcile()
  }

  // Whether the command or the launcher continued since the stop that took
  // generation and stopCount, or undefined if nothing is left to decide for
  // that stop.
  #continuedSince(generation, stopCount) {
    // pty-session ended (the command with it) before the launcher's end():
    // stopping now would leave the launcher stopped with nothing to resume.
    if (this.#ended || this.#helperGone) return undefined
    // The command was continued and stopped again meanwhile: the drain of
    // that stop decides, so that this one does not continue the command.
    if (stopCount !== this.#stopCount) return undefined
    // The command continued, or the launcher was stopped and continued
    // meanwhile.
    return generation !== this.#generation || !this.#stopped
  }

  // The command runs from here on: macOS's waitpid may never report a
  // continue (pty-session's cont line), so the launcher does not wait for it.
  #continueCommand() {
    if (this.#cmdPid === undefined) return
    this.#generation++
    this.#stopped = false
    this.#kill(-this.#cmdPid, 'SIGCONT')
  }

  #startWatch() {
    if (this.#watch !== undefined) return
    this.#watch = setInterval(() => {
      if (this.#isForeground()) this.reconcile()
    }, WATCH_MS)
  }

  #stopWatch() {
    clearInterval(this.#watch)
    this.#watch = undefined
  }
}

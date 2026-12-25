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

// The line protocol of pty-session (macOS) and of inner-session (Linux), which
// tells "started" instead of the pid.
export function parseEvent(line) {
  const m = /^(pid|stop) ([0-9]+)$/.exec(line)
  if (m) return { type: m[1], value: Number(m[2]) }
  if (line === 'cont' || line === 'started') return { type: line }
  return undefined
}

export class PtyJob {
  #relay
  #isForeground
  #kill
  #send
  #stopSelf
  #log
  #helperPid
  #cmdPid
  #stopped = false
  #ended = false
  #helperGone = false
  #isStopped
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
  // pty-session told a continue of the command (the leader of its group)
  // while the launcher prepared to stop, or was stopped by #onStop, with the
  // command taken as stopped: the rest of the group is continued once the
  // launcher decides not to stop (see #onStop), or once it continues (fg /
  // bg, see reconcile()), unless another stop comes first.
  #contWhileStopping = false
  // #onStop() stopped the launcher, and no reconcile() came since: the
  // launcher is stopped until fg / bg (or it could not stop).
  #selfStopped = false
  #watch
  #events
  // Aborts the check (Relay#confirm) of a stop when anything changes.
  #abort
  #onConfirm

  // relay: the Relay of the pty. isForeground(): whether the launcher is in
  // the foreground of the user's terminal. kill(pid, sig): process.kill,
  // ignoring a process already gone. stopSelf({ group }): stops the launcher
  // by SIGTSTP, its process group with group (returns when it continues, or
  // at once if it cannot stop: an orphaned process group).
  // send(sig), on Linux: signals the command's process group, whose pid
  // cannot be used outside the sandbox (see linux-channel.mjs).
  // onConfirm(result): called with the result of the check made before the
  // launcher stops (Relay#confirm), to log it and warn on a timeout.
  // isStopped(pid): whether the process is stopped, as processStopped.
  constructor({ relay, isForeground, kill, send, stopSelf, onConfirm = () => {}, isStopped = async () => undefined, log = () => {} }) {
    this.#onConfirm = onConfirm
    this.#relay = relay
    this.#isForeground = isForeground
    this.#kill = kill
    this.#send = send
    this.#stopSelf = stopSelf
    this.#isStopped = isStopped
    this.#log = log
  }

  // The pid of the command (and of its process group), once pty-session told it.
  get commandPid() {
    return this.#cmdPid
  }

  // Whether the command was started.
  get started() {
    return this.#cmdPid !== undefined
  }

  #signalCommand(sig) {
    if (this.#send) this.#send(sig)
    else this.#kill(-this.#cmdPid, sig)
  }

  // Reads the events of pty-session (helper: the spawned process, its fd 4 a
  // pipe). Resolves when the pipe closes.
  attach(helper, events) {
    this.#helperPid = helper.pid
    helper.on('exit', () => {
      this.#helperGone = true
      this.#abort?.abort()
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
  // While the launcher prepares to stop (the command stopped, the output is
  // drained, and with a check the terminal's answers are awaited), SIGINT and
  // SIGQUIT are dropped while the command is still stopped, so that Ctrl-Z
  // followed by Ctrl-C does not end it (outside the sandbox, that Ctrl-C goes
  // to the outer shell). Without a check the user's terminal is no longer raw
  // then: a Ctrl-C or Ctrl-\ typed signals the launcher. With a check they
  // are dropped as keys, and only signals sent to the launcher come here.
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
    this.#signalCommand(sig)
    this.#continueCommand()
  }

  // The launcher continued (SIGCONT), or may have changed foreground: relay
  // the input in the foreground, hold it in the background, and continue the
  // command if it is stopped. The same result however often it is called.
  // Output held for the check of a stop is written either way: in the
  // background it is relayed as before.
  reconcile() {
    this.#continueCount++
    if (this.#selfStopped) {
      this.#selfStopped = false
      if (this.#contWhileStopping && !this.#ended) {
        // A kill -CONT of the leader alone while the launcher was stopped
        // leaves the rest of the group stopped, and the command is no longer
        // taken as stopped: continue the group, as when it was not told.
        this.#log('pty-job: the command was continued while the launcher was stopped: continue its group')
        this.#continueCommand()
      }
    }
    this.#reconcile({ continueStopped: true })
  }

  #reconcile({ continueStopped }) {
    this.#changed()
    if (this.#ended) {
      // The command ended while the launcher was stopped, and bg continued
      // it: the output it writes now (the held output, its warnings) is
      // read by the outer shell, not counted for the check at the end.
      if (!this.#isForeground()) this.#relay.noteBackground?.()
      return
    }
    if (this.#isForeground()) {
      this.#relay.resume()
      this.#stopWatch()
    } else {
      this.#relay.suspend({ background: true })
      this.#startWatch()
    }
    this.#relay.releaseOutput?.()
    if (continueStopped && this.#stopped) this.#continueCommand()
  }

  // The launcher got SIGCONT. A stop from outside (kill -TSTP / -STOP of the
  // launcher) cannot be told from other SIGCONTs, and the outer shell may
  // have changed the terminal meanwhile: set it again, then reconcile.
  continued() {
    if (!this.#ended) this.#relay.refresh()
    this.reconcile()
  }

  // The launcher got SIGTSTP from outside (kill -TSTP of the launcher), not
  // by the command's stop. The terminal leaves raw mode before the launcher
  // stops, as on Ctrl-Z: a shell that keeps the modes a stopped job left for
  // the commands it starts (fish keeps -isig) would otherwise give them a
  // terminal where Ctrl-C does nothing. Not while the input is dropped
  // (discard): the answers of the terminal awaited then would reach the outer
  // shell. Not after end() either: the launcher is ending, and its checks at
  // the end may drop the input. Once it returns (fg / bg, or at once in an
  // orphaned process group), the input follows the foreground again, but a
  // stopped command is not continued: the SIGCONT of fg / bg continues it
  // (continued()), and without one a command stopped by SIGSTOP stays
  // stopped (see #onStop). While preparing to stop (#onStop), the stop is
  // left to it: the SIGCONT tells it that the launcher continued.
  stopFromOutside() {
    this.#log('pty-job: SIGTSTP from outside: stop the launcher')
    if (!this.#ended && !this.#relay.discarding) this.#relay.suspend()
    this.#stopSelf({ group: false })
    if (this.#stopping > 0) return
    this.#reconcile({ continueStopped: false })
  }

  // The command ended: no more stopping, watching or signals before the pid.
  // Output held for the check of a stop is read again, up to the end of the
  // pty: the launcher's check at the end counts it.
  end() {
    this.#ended = true
    this.#abort?.abort()
    this.#relay.releaseOutput?.()
    this.#stopWatch()
    for (const sig of this.#pending.splice(0)) {
      if (this.#helperPid !== undefined) this.#kill(-this.#helperPid, sig)
    }
  }

  // Ends what is left in the command's group and in pty-session's.
  killAll() {
    if (this.#cmdPid !== undefined) this.#signalCommand('SIGKILL')
    if (this.#helperPid !== undefined) this.#kill(-this.#helperPid, 'SIGKILL')
  }

  #onLine(line) {
    const ev = parseEvent(line)
    // On Linux a pid from inside the sandbox is of another process outside.
    if (ev === undefined || ev.type === (this.#send ? 'pid' : 'started')) {
      this.#log('pty-session: unknown event:', line.slice(0, 100))
      return
    }
    if (ev.type === 'pid' || ev.type === 'started') {
      if (this.#cmdPid !== undefined) return
      this.#cmdPid = ev.value ?? 'in the sandbox'
      for (const sig of this.#pending.splice(0)) this.signal(sig)
      return
    }
    this.#changed()
    if (ev.type === 'cont') {
      // Not continued here: the stop lines after this one may already be on
      // their way, and a SIGCONT now would undo that stop.
      if ((this.#stopping > 0 || this.#selfStopped) && this.#stopped && !this.#ended) this.#contWhileStopping = true
      this.#stopped = false
      return
    }
    this.#contWhileStopping = false
    this.#stopped = true
    this.#stopCount++
    this.#log('pty-session: the command stopped by signal', ev.value)
    this.#onStop(ev.value).catch((e) => this.#log('pty-job: stop:', e.message))
  }

  // The command or the launcher may have stopped or continued.
  #changed() {
    this.#generation++
    this.#abort?.abort()
  }

  // Whether the launcher should go on stopping (see #onStop): 'go', 'gone'
  // (pty-session ended, the command with it, before the launcher's end():
  // stopping now would leave the launcher stopped with nothing to resume),
  // 'newer' (the command was continued and stopped again meanwhile: the drain
  // of that stop decides, so that this one does not continue the command), or
  // 'continued' (the command continued, or the launcher was stopped and
  // continued meanwhile).
  #stopState(generation, stopCount) {
    if (this.#ended || this.#helperGone) return 'gone'
    if (stopCount !== this.#stopCount) return 'newer'
    if (generation !== this.#generation || !this.#stopped) return 'continued'
    return 'go'
  }

  async #onStop(signal) {
    const generation = this.#generation
    const stopCount = this.#stopCount
    let state
    // Until the launcher stops itself: signals that come while it is stopped
    // (kill -INT %1) are passed after it continues, as before.
    this.#stopping++
    try {
      // With a check (Relay#lateReplies), keys typed from now on are dropped
      // (the terminal's answers to what the command wrote are among them);
      // without, they stay in the terminal, for the outer shell.
      const checking = Boolean(this.#relay.lateReplies && this.#relay.discard())
      if (!checking) this.#relay.suspend()
      // What the command wrote before it stopped reaches the terminal first.
      await this.#relay.drain()
      // The signals that came while draining are handled here, still dropped.
      await afterPoll()
      state = this.#stopState(generation, stopCount)
      if (state === 'go' && checking) {
        // Other processes of the sandbox may go on writing: nothing more
        // reaches the terminal until the launcher continues.
        this.#relay.holdOutput()
        const abort = new AbortController()
        this.#abort = abort
        const result = await this.#relay.confirm({ signal: abort.signal })
        if (this.#abort === abort) this.#abort = undefined
        this.#onConfirm(result)
        state = this.#stopState(generation, stopCount)
      }
      if (state === 'go') {
        // macOS may not have told a continue from another terminal (kill
        // -CONT): the launcher would stop with the command running, its
        // output held until fg. Continue the rest of the group too, as fg
        // would (the reconcile() below: the command is still taken as stopped).
        const stopped = await this.#isStopped(this.#cmdPid)
        state = this.#stopState(generation, stopCount)
        if (state === 'go' && stopped === false) {
          this.#log('pty-job: the command was continued: the launcher does not stop')
          state = 'continued'
        }
      }
      // The terminal leaves raw mode for the outer shell (after the check of
      // the command too: keys typed until then are dropped).
      if (state === 'go' && checking) this.#relay.suspend()
    } finally {
      this.#stopping--
    }
    if (state === 'continued') {
      if (this.#contWhileStopping) {
        // A kill -CONT of the leader alone leaves the rest of the group
        // stopped: continue it, as fg would.
        this.#log('pty-job: the command was continued while the launcher prepared to stop: continue its group')
        this.#continueCommand()
      }
      // Go on from the state now.
      this.reconcile()
      return
    }
    if (state !== 'go') return
    this.#log('pty-job: stop the launcher')
    const beforeStop = this.#generation
    const continueCount = this.#continueCount
    this.#selfStopped = true
    this.#stopSelf({ group: true })
    // Continued (fg / bg), or not stopped at all (an orphaned process group).
    await afterPoll()
    if (this.#selfStopped) {
      // The launcher could not stop: no SIGCONT came. A continue told
      // meanwhile does not continue the group, as one told after it does
      // not, even if a late SIGCONT comes. A newer stop line cleared the
      // flag: one set after that line belongs to the newer stop.
      this.#selfStopped = false
      if (stopCount === this.#stopCount) this.#contWhileStopping = false
    }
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

  // The command runs from here on: macOS's waitpid may never report a
  // continue (pty-session's cont line), so the launcher does not wait for it.
  #continueCommand() {
    if (this.#cmdPid === undefined) return
    this.#changed()
    this.#stopped = false
    this.#contWhileStopping = false
    this.#signalCommand('SIGCONT')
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

// The pty the launcher gives the sandbox when sclaude / sbx run interactively
// (outside the sandbox). The sandbox gets only this pty, never the user's
// terminal, and when the command ends the pty goes with it: processes left
// in the sandbox cannot read or write the user's terminal.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { WHY_INPUT_END, WHY_INPUT_ERROR, WHY_OUTPUT_FAILED } from './hangup.mjs'
import { CONFIRM_QUERY, DsrQueryCounter, DsrReplyCounter } from './late-reply.mjs'
import { LINUX, TTY_PATH } from './platform.mjs'

export const PTY_PATH = TTY_PATH

// Writes nothing to each given descriptor: a terminal whose other side was
// closed (the tab closed, ssh dropped) fails with EIO, a live one returns 0.
// SIGTTOU is ignored, so that a launcher in the background of a terminal
// with tostop is not stopped. Nothing is read from the terminal.
// POSIX::write, not open '>&=': once the shell that had the terminal exits,
// macOS revokes the terminal, and fdopen fails on it with EBADF while
// write(2) still fails with EIO.
// The answer is the exit code: the descriptors are the terminal, so nothing
// can be written to tell why. 0: gone (EIO), 1: there, 2: the script
// failed, 128 + errno: a write failed otherwise (the first one). The body is
// in eval: die exits with $!, which may be 1 or 128 + an errno.
const GONE_SCRIPT = `
$SIG{TTOU} = 'IGNORE';
my $code = eval {
  require POSIX;
  my ($gone, $err) = (0, 0);
  for my $n (@ARGV) {
    next if defined POSIX::write($n, '', 0);
    if ($!{EIO}) { $gone = 1 } elsif (!$err) { $err = 0 + $! }
  }
  $gone ? 0 : $err ? 128 + ($err < 128 ? $err : 0) : 1;
};
exit(defined $code ? $code : 2);
`

const errnoName = (n) => Object.entries(os.constants.errno).find(([, v]) => v === n)?.[0] ?? `errno ${n}`

// Whether a terminal is gone: { state: 'gone' | 'alive' | 'unknown', reason }
// (reason only for unknown). `map` maps the child's descriptors 0 to 2 to
// the launcher's descriptors to check there (e.g. { 0: 0, 2: 2 }): Bun
// cannot pass the launcher's 0 to another position. The caller takes
// unknown (no perl, no answer in time) as "not gone": the command is ended
// only when the terminal is surely gone.
export function checkTerminal(map, { timeoutMs = 2000, perl = '/usr/bin/perl' } = {}) {
  const positions = [0, 1, 2].filter((i) => map[i] !== undefined)
  if (positions.length === 0) return Promise.resolve({ state: 'alive' })
  return new Promise((resolve) => {
    const unknown = (reason) => resolve({ state: 'unknown', reason })
    let child
    try {
      child = spawn(perl, ['-e', GONE_SCRIPT, ...positions.map(String)], {
        env: {},
        stdio: [0, 1, 2].map((i) => map[i] ?? 'ignore'),
      })
    } catch (e) {
      unknown(`cannot run perl: ${e.message}`)
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      unknown(`no answer in ${timeoutMs / 1000}s`)
    }, timeoutMs)
    child.on('error', (e) => {
      clearTimeout(timer)
      unknown(`cannot run perl: ${e.message}`)
    })
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolve({ state: 'gone' })
      else if (code === 1) resolve({ state: 'alive' })
      else if (code === 2) unknown('perl failed')
      else if (code > 128 && code < 255) unknown(`write failed: ${errnoName(code - 128)}`)
      else unknown(`perl ended with ${signal ?? code}`)
    })
  })
}

// node-pty's prebuilt native module. Only open() and resize() are used: its
// spawn needs spawn-helper, which is not shipped. The executable loads the copy
// in lib/ (scripts/build.sh), the source tree the one in node_modules. There is
// no prebuilt one for Linux: scripts/build-pty.sh builds it.
export function nativePath(srcDir) {
  if (LINUX) return path.join(srcDir, 'node_modules/node-pty/build/Release/pty.node')
  return path.join(srcDir, 'node_modules/node-pty/prebuilds', `darwin-${process.arch}`, 'pty.node')
}

export function loadNative(file) {
  return createRequire(import.meta.url)(file)
}

// Whether descriptors a and b are the same terminal.
export function sameTerminal(a, b) {
  try {
    const sa = fs.fstatSync(a)
    const sb = fs.fstatSync(b)
    return sa.isCharacterDevice() && sb.isCharacterDevice() && sa.rdev === sb.rdev
  } catch {
    return false
  }
}

// Make what is written to `stream` (process.stderr) counted by the relay
// (Relay#noteOutput) as it is written.
export function countStderr(relay, stream = process.stderr) {
  const write = stream.write
  stream.write = function (chunk, encoding, cb) {
    relay.noteOutput(chunk, encoding)
    return write.call(this, chunk, encoding, cb)
  }
}

// Whether the process is in the foreground process group of its terminal.
// Node has no tcgetpgrp. Anything unexpected is "no".
export function isForeground(pid) {
  const r = spawnSync('/bin/ps', ['-o', 'pgid=,tpgid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  if (r.status !== 0) return false
  return foregroundOf(r.stdout)
}

// isForeground without blocking, for the launcher stopping on Ctrl-Z: ps
// runs in a process group of its own (detached), so that another Ctrl-Z
// does not stop it (spawnSync would wait for it for good). False when ps
// fails or takes longer than `timeoutMs`.
export function isForegroundAsync(pid, { timeoutMs = 1000, ps = '/bin/ps' } = {}) {
  return new Promise((resolve) => {
    let out = ''
    let timer
    const finish = (v) => {
      clearTimeout(timer)
      resolve(v)
    }
    let child
    try {
      child = spawn(ps, ['-o', 'pgid=,tpgid=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'], detached: true })
    } catch {
      finish(false)
      return
    }
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      resolve(false)
    }, timeoutMs)
    child.stdout.on('data', (d) => (out += d))
    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === 0 && foregroundOf(out)))
  })
}

export function foregroundOf(psOutput) {
  const m = /^\s*([0-9]+)\s+([0-9]+)\s*$/.exec(psOutput)
  return m !== null && Number(m[1]) > 0 && m[1] === m[2]
}

// Whether the terminal on fd has tostop (a background process group writing
// to it is stopped by SIGTTOU): true, false, or undefined if it cannot be
// read. Reading the settings does not stop a background process. Bun cannot
// pass fd 1 or 2 as the child's stdin: it goes as fd 3, and sh makes it
// stty's stdin. Not `stty -f /dev/fd/3`: it opens the terminal again for
// reading, which fails for a write-only fd (`2>/dev/tty`).
export function readTostop(fd) {
  const r = spawnSync('/bin/sh', ['-c', 'exec /bin/stty -a <&3'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore', fd] })
  if (r.status !== 0) return undefined
  return tostopOf(r.stdout)
}

// tostop in the output of stty -a: true for tostop, false for -tostop.
export function tostopOf(sttyOutput) {
  const m = /(?:^|\s)(-?)tostop(?=\s|$)/.exec(sttyOutput ?? '')
  return m === null ? undefined : m[1] === ''
}

// Whether the launcher may write to a terminal without being stopped: a
// background process group writing to a terminal with tostop is stopped by
// SIGTTOU, and Bun cannot ignore it. Not a terminal, or the foreground: yes.
// The background: only if the terminal surely has -tostop.
export function mayWriteTerminal({ isTTY, isForeground: fg, readTostop: rt }) {
  if (!isTTY) return true
  if (fg()) return true
  return rt() === false
}

// Open a pty. The native open makes both sides O_NONBLOCK, which programs in
// the sandbox would see on their stdin (EAGAIN on read): the slave is opened
// again by its path (blocking) and the native one closed. The launcher is not
// a session leader, so it does not take the pty as its controlling terminal.
// `mode` is the mode the slave is opened with: 'w' for an output pty, which
// the sandbox cannot read (a pager reading keys from it fails at once
// instead of waiting for keys that never come).
export function openPty(native, { cols, rows, mode = 'r+' }) {
  const t = native.open(cols, rows)
  try {
    if (!PTY_PATH.test(t.pty)) throw new Error(`unexpected pty: ${t.pty}`)
    const slave = fs.openSync(t.pty, mode)
    fs.closeSync(t.slave)
    return { master: t.master, slave, path: t.pty }
  } catch (e) {
    for (const fd of [t.master, t.slave]) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
    throw e
  }
}

// Copy the settings of the user's terminal (the launcher's stdin) to the pty,
// so that line editing works as in the terminal (erasing UTF-8 characters,
// for one). A new pty has the system defaults.
export function copyTermios(slave) {
  const r = spawnSync('/bin/stty', ['-g'], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'ignore'] })
  const saved = (r.stdout ?? '').trim()
  // Linux: "500:5:bf:8a3b:3:1c:...".
  const format = LINUX ? /^[0-9a-f]+(:[0-9a-f]+)+$/ : /^gfmt1(:[A-Za-z0-9]+=[0-9a-fA-F]+)+$/
  if (r.status !== 0 || !format.test(saved)) {
    throw new Error('cannot read the settings of the terminal (stty -g)')
  }
  const w = spawnSync('/bin/stty', [saved], { stdio: [slave, 'ignore', 'ignore'] })
  if (w.status !== 0) throw new Error('cannot set the settings of the pty (stty)')
}

// An output pty passes the bytes as they are (no CRLF): the user's terminal
// processes them as it did before. The slave may be write-only: tcsetattr
// works on it.
export function setOutputOnly(slave) {
  const w = spawnSync('/bin/stty', ['-opost'], { stdio: [slave, 'ignore', 'ignore'] })
  if (w.status !== 0) throw new Error('cannot set the output pty (stty -opost)')
}

// The size of the terminal on fd, read again (node updates the columns and
// rows of its streams only on SIGWINCH, which a background or stopped
// launcher does not get, and so do getWindowSize() of node and Bun).
// undefined if it cannot be read. As in readTostop, Bun cannot pass fd 1 or
// 2 as the child's stdin (stty would not run at all): it goes as fd 3, and
// sh makes it stty's stdin. Bun cannot pass fd 0 as fd 3, so fd 0 is not
// read here; the callers pass fd 1 or 2.
export function readSize(fd) {
  const r = spawnSync('/bin/sh', ['-c', 'exec /bin/stty size <&3'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore', fd] })
  const m = /^([0-9]+) ([0-9]+)\s*$/.exec(r.stdout ?? '')
  if (r.status !== 0 || !m) return undefined
  const rows = Number(m[1])
  const columns = Number(m[2])
  return rows > 0 && columns > 0 ? { rows, columns } : undefined
}

// Without pty mode, what each of stdin, stdout and stderr becomes, from
// whether it is a terminal (isTTY) and which terminal (rdev):
// - stdin: 'ignore' (/dev/null) if it is a terminal, else 'inherit'
// - stdout, stderr: the index of an output pty in `ptys` if it is a
//   terminal, else 'inherit'. stdout and stderr on the same terminal share
//   one pty, keeping the order of their output.
// `ptys` lists the output ptys to make, each with the fd (1 or 2) it relays
// to: the launcher's stdout, or its stderr for a pty of stderr alone.
export function nonPtyPlan({ stdin, stdout, stderr }) {
  const ptys = []
  const plan = { stdin: stdin.isTTY ? 'ignore' : 'inherit', stdout: 'inherit', stderr: 'inherit', ptys }
  if (stdout.isTTY) {
    ptys.push({ fd: 1 })
    plan.stdout = 0
  }
  if (stderr.isTTY) {
    if (stdout.isTTY && stdout.rdev === stderr.rdev) plan.stderr = 0
    else {
      ptys.push({ fd: 2 })
      plan.stderr = ptys.length - 1
    }
  }
  return plan
}

// The stdio of the command: stdin and stdout are the pty (pty mode needs both
// to be terminals); stderr too if it is a terminal, else as it is.
export function ptyStdio(stderrIsTTY, slave) {
  return [slave, slave, stderrIsTTY ? slave : 'inherit']
}

// Above this many queued input bytes, stop reading the user's terminal.
const QUEUE_HIGH = 1024 * 1024
const QUEUE_LOW = 64 * 1024
const RETRY_MS = 10
// The wait before reading the master again when it has nothing: doubled up to
// the maximum while idle, and back to the minimum on output or a key.
const READ_MIN_MS = 1
const READ_MAX_MS = 16
// drain(): the output is read out when it is all written to the terminal and
// nothing comes for QUIET_MS, or after DRAIN_MAX_MS.
const QUIET_MS = 20
const DRAIN_MAX_MS = 200
// While writing to the terminal fails, onTerminalLost is called at most once
// in this time.
const RECHECK_MS = 1000
// In the background, whether the launcher is back in the foreground is
// checked (ps) at most this often, when a query is written.
const BACKGROUND_RECHECK_MS = 100

// Relays the user's terminal and the pty: keys to the master, the master's
// output to the terminal, and the terminal's size to the pty. Without
// `input` (an output pty) no keys are relayed and the terminal is left in
// its mode. `onResize` is called after the pty is resized. `filter` (a
// TermFilter, for an output pty) is given what is read from the master, and
// only what it returns is written to the terminal.
//
// Writes to the master are queued and written with fs.write: on EAGAIN they
// are retried later. The master is O_NONBLOCK, and net.Socket / fs.writeSync
// would spin on EAGAIN and stop the event loop (node-pty avoids them for the
// same reason). Reads are fs.read with the same retry: Bun's tty.ReadStream
// closes itself on the first EAGAIN. After close() nothing is read or written:
// the fd number may be reused.
//
// The input stops for good when the terminal or the pty ends (stopInput), and
// for a while when the command is stopped by Ctrl-Z or the launcher is in the
// background (suspend / resume). The terminal is raw only while the input is
// relayed, and its mode is changed only in the foreground: tcsetattr in the
// background stops the launcher (SIGTTOU).
//
// With `lateReplies` (pty mode, stdin and stdout the same terminal), the
// input is dropped instead of stopped once the command has ended (the pty
// ended) or stopped (discard), and confirm() writes a status query and drops
// the terminal's answers until they have caught up with the queries written
// (late-reply.mjs): the outer shell then never reads an answer to what the
// sandbox wrote. While dropping, the output of the pty can be held (other
// processes of the sandbox go on writing after the command stopped) until
// releaseOutput (hold() and release()).
export class Relay {
  #native
  #master
  #input
  #output
  #log
  #reading = false
  #readTimer
  #readWait = READ_MIN_MS
  #readDone = false
  #resolveEnded
  #buf = Buffer.allocUnsafe(64 * 1024)
  #queue = []
  #queued = 0
  #writing = false
  #timer
  #closed = false
  #closing
  #inputStopped = false
  // Whether the last write to the terminal failed.
  #outputFailing = false
  #recheckMs
  // When onTerminalLost was last called for a failed write, and the timer of
  // the call put off until RECHECK_MS after it.
  #recheckedAt
  #recheckTimer
  #raw = false
  #suspended = false
  #lastData = 0
  // Whether output is being written to the terminal, and when the last write
  // ended. (#writing is for the input written to the master.)
  #showing = false
  #lastShown = 0
  // Called when the writes to the terminal in flight have ended (close()).
  #onShown = []
  // The write of the end of a link (see #endRead), until it has ended.
  #tail
  // hold(): the output read is kept here, unfiltered, until release().
  #held = false
  #heldData = []
  #isForeground
  #readSize
  #ended
  #idle
  #onData = (d) => this.#onInput(d)
  #onInputEnd = () => {
    this.#stopInput('end of the terminal input')
    this.#onTerminalLost(WHY_INPUT_END)
  }
  #onInputError = (e) => {
    this.#stopInput(`terminal input: ${e.message}`)
    this.#onTerminalLost(WHY_INPUT_ERROR)
  }
  #lateReplies
  #started = false
  #exitHooked = false
  // The status queries written to the terminal, and the answers read (never
  // more than the queries: an answer beyond them is to a query not counted,
  // or an old one).
  #queries = 0
  #replies = 0
  #queryCounter = new DsrQueryCounter()
  #replyCounter = new DsrReplyCounter()
  // The launcher is in the background and does not read the input: the
  // outer shell reads the answers to the queries written meanwhile, which are
  // not counted (`#uncounted` of them). Set by suspend({ background }),
  // noteBackground and resume() in the background; cleared when the input is
  // read again in the foreground (#readInput), or when a query is written in
  // the foreground (#countQueries checks, at most once in
  // BACKGROUND_RECHECK_MS: the launcher may come back without reading the
  // input again, as after the command ended in the background).
  #background = false
  #uncounted = 0
  #backgroundCheckedAt
  // Dropping the input (see discard), and the bytes dropped.
  #discarding = false
  #discarded = 0
  // The master cannot be written (the pty ended): keys are not queued.
  #masterBroken = false
  // A check of a stop aborted (the command continued) after its query was
  // written: the answers to wait for (`replies`) until `deadline` before the
  // input is relayed again (see resume), so that the answer to the query does
  // not reach the command as keys.
  #await
  // resume() came while waiting (#await): the input is relayed once the
  // answers catch up or the deadline passes. { timer, since, discarded }.
  #awaitResume
  // The confirm() running, and what wakes it up.
  #confirmChain = Promise.resolve()
  #wake
  #onResize = () => this.#resize()
  #onExit = () => this.#restoreRaw()
  #onResized
  #onTerminalLost
  #size
  #filter
  #mayWriteRestore

  // `size`: the size the pty was opened with.
  // `onTerminalLost(why)` is called when the terminal input ends, and each
  // time a write to the terminal fails, at most once in `recheckMs`, with
  // what happened (the WHY_ constants of hangup.mjs): the terminal
  // may be gone (see hangup.mjs). A write may fail while the terminal is
  // there (an orphaned background process group with `stty tostop` gets
  // EIO), and the terminal may be closed afterwards.
  // `isForeground()`: whether the launcher is in the foreground of the
  // user's terminal. `readSize()`: the size of the user's terminal now.
  // `mayWriteRestore()`: whether to write the bytes that set back the states
  // the command left changed (see mayWriteTerminal), asked only when there
  // are some.
  constructor({
    native,
    master,
    input,
    output,
    size,
    filter,
    onResize = () => {},
    onTerminalLost = () => {},
    log = () => {},
    recheckMs = RECHECK_MS,
    isForeground: fg = () => isForeground(process.pid),
    readSize: rs = () => readSize(1),
    mayWriteRestore = () => true,
    lateReplies = false,
  }) {
    this.#mayWriteRestore = mayWriteRestore
    this.#lateReplies = Boolean(lateReplies && input)
    this.#isForeground = fg
    this.#readSize = rs
    this.#size = size
    this.#filter = filter
    this.#native = native
    this.#master = master
    this.#input = input
    this.#output = output
    this.#onResized = onResize
    this.#onTerminalLost = onTerminalLost
    this.#recheckMs = recheckMs
    this.#log = log
  }

  start() {
    this.#started = true
    this.#ended = new Promise((resolve) => (this.#resolveEnded = resolve))
    this.#output.on('error', (e) => this.#outputError(e))
    this.#output.on('resize', this.#onResize)
    if (this.#input) this.#startInput()
    this.#read()
  }

  // In the background (the launcher was stopped and put there while
  // starting), the input is held as by suspend() until resume().
  #startInput() {
    this.#hookExit()
    this.#input.on('error', this.#onInputError)
    this.#input.on('end', this.#onInputEnd)
    this.#suspended = true
    if (!this.resume()) this.#input.pause()
  }

  // Whether the input is held (see suspend).
  get suspended() {
    return this.#suspended
  }

  // Whether confirm() can be used (see the constructor).
  get lateReplies() {
    return this.#lateReplies
  }

  // Whether the input is being dropped (see discard).
  get discarding() {
    return this.#discarding
  }

  // Hold the input: keys stay in the terminal (for the outer shell), and the
  // terminal leaves raw mode. Keys already read are written on resume. The
  // output is still relayed (or held, see holdOutput). It ends dropping the
  // input (discard). The answers not read yet (to the queries of the
  // output, and to an aborted check, see #await) are given up: the outer
  // shell reads them now, and later checks must not wait for them. Also when
  // the input is held already: a query may have been counted in the
  // foreground before the input was read again. `background`: the launcher
  // is in the background, where the queries written are not counted.
  suspend({ background = false } = {}) {
    if (background) this.#setBackground()
    if (!this.#input || this.#inputStopped) return
    this.#endAwait('suspended')
    this.#giveUpAll()
    if (this.#suspended) return
    this.#discarding = false
    this.#suspended = true
    this.#input.off('data', this.#onData)
    this.#input.pause()
    this.#restoreRaw()
  }

  // Relay the input again if the launcher is in the foreground: the size of
  // the terminal is read again (it may have changed while the launcher was
  // stopped, without SIGWINCH) and given to the pty, and the terminal is raw.
  // Returns whether the input is relayed.
  // While dropping the input (discard), the input is relayed again, unless
  // the pty has ended. After a check aborted (see #await), the input is
  // dropped until the terminal has answered its query, at most until a second
  // after the query was written.
  resume() {
    if (!this.#input) return false
    if (this.#discarding) {
      if (this.#inputStopped || this.#closed || this.#masterBroken) return false
      // Called again while waiting (reconcile() from SIGCONT, then from the
      // aborted stop): the wait goes on as it is.
      if (this.#awaitResume) return true
      const a = this.#await
      if (a) {
        const now = Date.now()
        if (this.#replies < a.replies && now < a.deadline) {
          this.#awaitResume = {
            since: now,
            discarded: this.#discarded,
            timer: setTimeout(() => this.#awaitTimeout(), a.deadline - now),
          }
          this.#log(`relay: the check was aborted: drop the input until the terminal answers its query (up to ${a.deadline - now} ms)`)
          return true
        }
        this.#giveUpAwait()
      }
      this.#relayAgain()
      return true
    }
    if (!this.#suspended) return !this.#inputStopped && !this.#closed
    if (this.#inputStopped || this.#closed) return false
    if (!this.#isForeground()) {
      this.#setBackground()
      return false
    }
    const size = this.#readSize()
    if (size) this.resize(size)
    this.#readInput()
    // Above QUEUE_HIGH the queue resumes the input when it is written.
    if (this.#queued <= QUEUE_HIGH) this.#input.resume()
    this.#pump()
    return true
  }

  // Relay the input again after dropping it (discard).
  #relayAgain() {
    this.#discarding = false
    if (this.#queued > QUEUE_HIGH) this.#input.pause()
    this.#pump()
  }

  // The answers waited for after an aborted check are given up (as at the
  // timeout of a check): later checks do not wait for them. Answers to the
  // queries the command wrote since are still waited for. Returns the number
  // of answers given up.
  #giveUpAwait() {
    const a = this.#await
    this.#await = undefined
    if (!a || this.#replies >= a.replies) return 0
    const given = a.replies - this.#replies
    this.#replies = a.replies
    return given
  }

  // Every answer not read yet is given up (the outer shell reads them), with
  // the wait after an aborted check (#await).
  #giveUpAll() {
    this.#await = undefined
    const given = this.#queries - this.#replies
    if (given <= 0) return
    this.#replies = this.#queries
    this.#log(`relay: the input goes to the outer shell: give up the answers not read yet (${given})`)
  }

  // The launcher is in the background after the command ended (no suspend
  // then): the queries written from now on are not counted, and the answers
  // not read yet are given up, as by suspend({ background: true }). The
  // input is left as it is.
  noteBackground() {
    this.#setBackground()
    this.#giveUpAll()
  }

  #setBackground() {
    if (this.#background) return
    this.#background = true
    this.#backgroundCheckedAt = Date.now()
  }

  // Back in the foreground: the queries are counted again.
  #setForeground() {
    if (!this.#background) return
    this.#background = false
    if (this.#uncounted > 0) this.#log(`relay: back in the foreground: the queries written in the background were not counted (${this.#uncounted})`)
    this.#uncounted = 0
  }

  // Count the queries in what is written to the terminal: not in the
  // background (see #background). The counter sees everything, so that a
  // sequence split across writes is still told.
  #countQueries(d) {
    const n = this.#queryCounter.push(d)
    if (n === 0) return
    if (this.#background) {
      const now = Date.now()
      let background = true
      // ps runs at most once in BACKGROUND_RECHECK_MS, however many queries.
      if (now - this.#backgroundCheckedAt >= BACKGROUND_RECHECK_MS) {
        this.#backgroundCheckedAt = now
        background = !this.#isForeground()
      }
      if (background) {
        this.#uncounted += n
        return
      }
      this.#setForeground()
    }
    this.#queries += n
  }

  // The deadline of the wait after an aborted check passed.
  #awaitTimeout() {
    this.#giveUpAwait()
    this.#endAwait('timeout')
    this.#relayAgainAfterAwait()
  }

  #relayAgainAfterAwait() {
    if (!this.#discarding || this.#inputStopped || this.#closed || this.#masterBroken) return
    this.#relayAgain()
  }

  // The wait after an aborted check ends (see resume): logged with why, how
  // long it waited and the bytes dropped meanwhile. Nothing if resume() did
  // not come while waiting.
  #endAwait(why) {
    const w = this.#awaitResume
    if (!w) return
    this.#awaitResume = undefined
    clearTimeout(w.timer)
    this.#log(`relay: stop dropping the input after the aborted check: ${why} (${Date.now() - w.since} ms, ${this.#discarded - w.discarded} bytes dropped)`)
  }

  // Read the terminal input again (after suspend): raw mode, and the
  // listener. The caller resumes the stream.
  #readInput() {
    this.#setForeground()
    this.#setRaw()
    this.#hookExit()
    this.#suspended = false
    this.#input.on('data', this.#onData)
  }

  #hookExit() {
    if (this.#exitHooked) return
    this.#exitHooked = true
    process.on('exit', this.#onExit)
  }

  #unhookExit() {
    if (!this.#exitHooked) return
    this.#exitHooked = false
    process.off('exit', this.#onExit)
  }

  // Drop the input from now on instead of relaying it: what the terminal
  // sends is only counted (see confirm), and the terminal stays raw, so that
  // keys are not echoed. From suspend, the input is read again, in the
  // foreground only. The input is always resumed: nothing is queued while
  // dropping, so a pause for QUEUE_HIGH (which a stopped command reading
  // nothing would never lift) must not stop the reading. Returns whether the
  // input is being dropped. Only with lateReplies, once started (the input
  // is not read before: the command never ran).
  discard() {
    if (!this.#lateReplies || !this.#started || this.#inputStopped) return false
    // Dropping again (another check, the end of the pty) after an aborted
    // check: the input is not relayed when its answer comes.
    this.#endAwait('dropping the input again')
    if (this.#discarding) return true
    if (this.#suspended) {
      if (!this.#isForeground()) return false
      this.#readInput()
    }
    this.#discarding = true
    this.#input.resume()
    return true
  }

  // The launcher continued (SIGCONT): if it was stopped while relaying (by a
  // signal from outside, which it cannot catch), the outer shell may have
  // changed the terminal's mode and size meanwhile. In the foreground while
  // the input is read (relayed, or dropped by discard), read the size again
  // and make the terminal raw again. Otherwise nothing: suspend() left the
  // terminal, and resume() sets it.
  refresh() {
    if (!this.#input || this.#suspended || this.#inputStopped || this.#closed) return
    if (!this.#isForeground()) return
    const size = this.#readSize()
    if (size) this.resize(size)
    this.#setRaw()
  }

  // Raw whatever node (libuv) or Bun thinks the mode is: they skip a switch
  // to the mode they set last, and the outer shell may have changed the
  // terminal since (a stop from outside, or suspend() in the background, which
  // leaves the terminal alone). false writes back the mode they saved when
  // they last made it raw, and true saves it again: the mode written back at
  // the exit stays the same. Only in the foreground (SIGTTOU otherwise).
  #setRaw() {
    try {
      this.#input.setRawMode(false)
      this.#input.setRawMode(true)
      this.#raw = true
    } catch (e) {
      this.#log('relay: cannot set raw mode:', e.message)
    }
  }

  // Hold the output of the pty while dropping the input (hold()) until
  // releaseOutput. Processes of the sandbox other than the stopped command
  // may go on writing, and a query among it must not reach the terminal
  // after the check (confirm).
  holdOutput() {
    if (!this.#discarding) return
    this.hold()
  }

  // Write what was held and read the pty again (release()).
  releaseOutput() {
    this.release()
  }

  // Stop the input for good: the terminal leaves raw mode (in the
  // foreground).
  stopInput(why) {
    this.#stopInput(why)
    if (this.#closing) this.#unhookExit()
  }

  // Count what the launcher writes to the terminal itself (on stderr, the
  // same terminal), which may hold names from the sandbox.
  noteOutput(chunk, encoding) {
    if (!this.#lateReplies) return
    const buf = Buffer.isBuffer(chunk) ? chunk : typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8') : Buffer.from(chunk)
    this.#countQueries(buf)
  }

  // Write CAN and a status query, and drop the input until the answers have
  // caught up with the queries, `timeoutMs` passed, the terminal input ended,
  // writing failed, or `signal` aborted. One at a time: a call waits for the
  // one running. Returns what happened; the caller decides what the input
  // does next (stopInput, suspend, resume).
  confirm({ timeoutMs = 1000, signal } = {}) {
    const run = this.#confirmChain.then(() => this.#confirm(timeoutMs, signal))
    this.#confirmChain = run.catch(() => {})
    return run
  }

  async #confirm(timeoutMs, signal) {
    const skip = (why) => ({ skipped: why })
    if (!this.#lateReplies) return skip('stdin and stdout are not the same terminal')
    if (!this.#started) return skip('not started')
    if (this.#inputStopped) return skip('the input is stopped')
    if (this.#outputFailing) return skip('writing to the terminal fails')
    if (signal?.aborted) return skip('aborted')
    if (!this.#isForeground()) return skip('not in the foreground')
    if (!this.discard()) return skip('the input cannot be read')
    // This check waits for every answer, those of an aborted check too.
    this.#await = undefined
    const start = Date.now()
    const discarded = this.#discarded
    let writeError
    // The queries up to this check's, once written.
    let written
    const result = await new Promise((resolve) => {
      let timer
      const done = (why) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.#wake = undefined
        resolve(why)
      }
      // Set at once: reconcile() resumes the input right after it aborts.
      const onAbort = () => {
        if (written !== undefined && this.#replies < written) {
          this.#await = { replies: written, deadline: start + timeoutMs }
        }
        done('aborted')
      }
      this.#wake = () => {
        if (this.#inputStopped) done('the input stopped')
        else if (writeError) done(`writing the query failed: ${writeError.message}`)
        else if (this.#replies >= this.#queries) done('answered')
      }
      signal?.addEventListener('abort', onAbort)
      timer = setTimeout(() => done('timeout'), timeoutMs)
      // Through the counter: its CAN ends a sequence the output left open,
      // on the terminal and in the counter alike.
      this.#queries += this.#queryCounter.push(CONFIRM_QUERY)
      written = this.#queries
      try {
        this.#output.write(CONFIRM_QUERY, (err) => {
          if (!err) return
          writeError = err
          this.#outputError(err)
          this.#wake?.()
        })
      } catch (e) {
        writeError = e
        this.#outputError(e)
        this.#wake?.()
      }
    })
    const timedOut = result === 'timeout'
    // The answers left are given up: later checks do not wait for them.
    if (timedOut) this.#replies = this.#queries
    return {
      result,
      timedOut,
      ms: Date.now() - start,
      queries: this.#queries,
      replies: this.#replies,
      discarded: this.#discarded - discarded,
    }
  }

  // Resolves when what was read from the pty is written to the terminal and
  // the output has been quiet for a moment, at most after DRAIN_MAX_MS: what
  // the command wrote before it stopped reaches the terminal first. The pty is
  // not read while a write is in flight, so a slow terminal must not count as
  // quiet; the moment after a write ends lets the next read come in.
  async drain() {
    const start = Date.now()
    for (;;) {
      const now = Date.now()
      if (this.#closed || now - start >= DRAIN_MAX_MS) return
      const quiet = now - Math.max(this.#lastData, this.#lastShown, start)
      if (!this.#showing && quiet >= QUIET_MS) return
      const wait = this.#showing ? QUIET_MS : QUIET_MS - quiet
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait, DRAIN_MAX_MS - (now - start))))
    }
  }

  // Stop writing the output to the terminal (an output pty, while the
  // launcher stops on Ctrl-Z): what is read from now on, including a read in
  // flight, is kept unfiltered until release(), so that the filter has seen
  // only what was written to the terminal or is being written. Kept output
  // is written when the pty ends or is closed (see #endRead).
  hold() {
    if (this.#readDone) return
    this.#held = true
    clearTimeout(this.#readTimer)
    this.#readTimer = undefined
  }

  // Write the kept output, and read and write again. Nothing after the pty
  // ended or was closed.
  release() {
    if (!this.#held) return
    this.#held = false
    if (this.#readDone) return
    // A read or a write in flight goes on by itself.
    if (!this.#reading && !this.#showing) this.#next()
  }

  // Write `buf` to the terminal as it is, after the output written or being
  // written (the same stream). Resolves with the error, if any: a failure
  // is the caller's to log, and does not count as a lost terminal.
  writeRaw(buf) {
    return this.#write(buf).then((err) => err ?? undefined)
  }

  // Ready for more output: what was kept first, then the pty.
  #next() {
    if (this.#readDone || this.#held) return
    if (this.#heldData.length > 0) {
      const d = Buffer.concat(this.#heldData.splice(0))
      const out = this.#filter ? this.#filter.push(d) : d
      if (out.length > 0) {
        this.#show(out)
        return
      }
    }
    this.#read()
  }

  #read() {
    this.#readTimer = undefined
    if (this.#readDone || this.#reading || this.#held) return
    this.#reading = true
    fs.read(this.#master, this.#buf, 0, this.#buf.length, null, (err, n) => {
      this.#reading = false
      if (this.#readDone) {
        this.#settle()
        return
      }
      if (err?.code === 'EAGAIN') {
        if (this.#held) return
        this.#readTimer = setTimeout(() => this.#read(), this.#readWait)
        this.#readWait = Math.min(this.#readWait * 2, READ_MAX_MS)
        return
      }
      if (err || n === 0) {
        this.#endRead(err ? `pty: ${err.message}` : 'end of the pty')
        return
      }
      this.#readWait = READ_MIN_MS
      this.#lastData = Date.now()
      // A copy: #buf is read into again while the output is being written.
      const d = Buffer.from(this.#buf.subarray(0, n))
      if (this.#held || this.#heldData.length > 0) {
        // After what was kept, in order.
        this.#heldData.push(d)
        this.#next()
        return
      }
      const out = this.#filter ? this.#filter.push(d) : d
      if (out.length === 0) {
        this.#read()
        return
      }
      this.#show(out)
    })
  }

  // Write the output to the terminal, then read more once it is written: a
  // slow terminal slows the command down instead of filling the memory. The
  // write's callback is waited for, not 'drain': after a failure Bun's stdout
  // keeps returning false from write() and emits 'error' only once, but calls
  // each write's callback with its result. Output whose write fails is
  // dropped; the next output is tried again.
  #show(d) {
    let done = false
    const next = (err) => {
      if (done) return
      done = true
      this.#showing = false
      this.#lastShown = Date.now()
      if (err) {
        // Part of the output may have reached the terminal, and what set a
        // state back may not have.
        this.#filter?.taint()
        this.#outputError(err)
      } else this.#outputOk()
      for (const f of this.#onShown.splice(0)) f()
      this.#next()
    }
    this.#showing = true
    // Counted as it is written: what is held is not on the terminal yet.
    if (this.#lateReplies) this.#countQueries(d)
    try {
      this.#output.write(d, next)
    } catch (e) {
      next(e)
    }
  }

  #endRead(why) {
    this.#readDone = true
    this.#held = false
    // Output kept by hold() is written as the command's: through the filter,
    // before its end and before the check at the end. The end of a link
    // (below) and close() wait for it.
    const kept = this.#heldData.splice(0)
    const d = kept.length > 0 ? Buffer.concat(kept) : undefined
    const out = d && (this.#filter ? this.#filter.push(d) : d)
    if (out?.length > 0) {
      this.#tail = this.#write(out).then((err) => {
        if (err) {
          this.#filter?.taint()
          this.#outputError(err)
        }
      })
    }
    // What the filter holds back is never written. end() returns what to
    // write after the output (nothing now: the filter ends a link left open
    // with each chunk), and nothing the second time.
    const tail = this.#filter?.end()
    if (tail?.length > 0) {
      const written = this.#write(tail).then((err) => {
        if (err) this.#outputError(err)
      })
      this.#tail = Promise.all([this.#tail, written])
    }
    clearTimeout(this.#readTimer)
    this.#readTimer = undefined
    if (this.#lateReplies) {
      // The command has ended (pty-session holds the slave until then): the
      // input is dropped until confirm(), not given back to the outer shell.
      // A suspended input is left alone: confirm() reads it again in the
      // foreground (reading in the background would stop the launcher).
      this.#endAwait('the pty ended')
      if (!this.#suspended) this.discard()
      this.#stopMaster()
    } else this.#stopWriting(why)
    this.#resolveEnded?.()
  }

  // close() waits until no read or write is in flight.
  #settle() {
    if (!this.#reading && !this.#writing) this.#idle?.()
  }

  // Resolves when the pty has ended, or after `ms`.
  waitEnd(ms) {
    let timer
    return Promise.race([this.#ended, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]).finally(() => clearTimeout(timer))
  }

  // Write to the terminal; resolves with the error, if any, once written.
  // Bun's stdout calls each write's callback with its result.
  #write(d) {
    // Counted as it is written, as in #show.
    if (this.#lateReplies) this.#countQueries(d)
    return new Promise((resolve) => {
      try {
        this.#output.write(d, resolve)
      } catch (e) {
        resolve(e)
      }
    })
  }

  // Stop relaying, wait for a write in flight, then close the master. With a
  // filter, once the output written to the terminal has ended, the states the
  // command may have left changed are set back. Resolves with what was set
  // back ({ restored: names, error: of the write }), or { restored, skipped:
  // true } when mayWriteRestore() says not to write them.
  close() {
    this.#closing ??= this.#close()
    return this.#closing
  }

  async #close() {
    this.#endRead('closing')
    clearTimeout(this.#recheckTimer)
    this.#recheckTimer = undefined
    this.#output.off('resize', this.#onResize)
    if (this.#reading || this.#writing) await new Promise((resolve) => (this.#idle = resolve))
    try {
      fs.closeSync(this.#master)
    } catch {}
    // While dropping the input, the terminal stays raw until stopInput.
    if (!this.#discarding) {
      this.#restoreRaw()
      this.#unhookExit()
    }
    if (!this.#filter) return { restored: [] }
    // A write failing now taints the filter: wait for it before restore().
    // Writes to a terminal are synchronous, so this does not wait long (a
    // stalled terminal stops the launcher in the write already).
    if (this.#showing) await new Promise((resolve) => this.#onShown.push(resolve))
    await this.#tail
    const { bytes, restored } = this.#filter.restore()
    if (bytes.length === 0) return { restored }
    // In the background of a terminal with tostop the write would stop the
    // launcher: the states are left as they are.
    if (!this.#mayWriteRestore()) return { restored, skipped: true }
    // Written even if the last write failed: it may work again.
    return { restored, error: await this.#write(bytes) }
  }

  #onInput(d) {
    if (this.#lateReplies) {
      this.#replies = Math.min(this.#replies + this.#replyCounter.push(d), this.#queries)
      if (this.#discarding) {
        this.#discarded += d.length
        this.#wake?.()
        // After an aborted check, the input is relayed again once its answer
        // came (what came with it in this read is dropped, as by a check).
        if (this.#awaitResume && this.#replies >= this.#await.replies) {
          this.#await = undefined
          this.#endAwait('answered')
          this.#relayAgainAfterAwait()
        }
        return
      }
    }
    this.#enqueue(d)
  }

  #enqueue(d) {
    if (!this.#input || this.#closed || this.#inputStopped || this.#masterBroken) return
    this.#queue.push(d)
    this.#queued += d.length
    // The echo of the key comes soon.
    this.#readWait = READ_MIN_MS
    if (this.#queued > QUEUE_HIGH) this.#input.pause()
    this.#pump()
  }

  #pump() {
    if (this.#closed || this.#writing || this.#timer !== undefined) return
    const buf = this.#queue[0]
    if (buf === undefined) return
    this.#writing = true
    fs.write(this.#master, buf, 0, buf.length, null, (err, n) => {
      this.#writing = false
      if (this.#closed) {
        this.#settle()
        return
      }
      if (err) {
        if (err.code === 'EAGAIN') {
          this.#timer = setTimeout(() => {
            this.#timer = undefined
            this.#pump()
          }, RETRY_MS)
          return
        }
        this.#queue = []
        this.#queued = 0
        if (this.#lateReplies) {
          // EIO once the slave is closed: the command has ended, and the
          // pty's end may not have been seen yet. Drop the input, as at the
          // end of the pty.
          this.#log('relay: writing to the pty failed; the input is dropped:', err.message)
          this.#masterBroken = true
          this.#endAwait('writing to the pty failed')
          if (!this.#suspended) this.discard()
          return
        }
        this.#stopInput(`pty: ${err.message}`)
        return
      }
      if (n < buf.length) this.#queue[0] = buf.subarray(n)
      else this.#queue.shift()
      this.#queued -= n
      // Not while suspended: a flowing stdin without a listener drops keys,
      // and in the background it would stop the launcher by SIGTTIN.
      if (this.#queued < QUEUE_LOW && !this.#inputStopped && !this.#suspended) this.#input.resume()
      this.#pump()
    })
  }

  #resize() {
    const { columns, rows } = this.#output
    this.resize({ columns, rows })
  }

  // Resize the pty to `size`. Nothing is done (onResize is not called) if
  // the size is the one the pty has.
  resize({ columns, rows }) {
    if (this.#closed || !columns || !rows) return
    if (this.#size && this.#size.columns === columns && this.#size.rows === rows) return
    this.#size = { columns, rows }
    try {
      this.#native.resize(this.#master, columns, rows)
    } catch (e) {
      this.#log('relay: resize:', e.message)
      return
    }
    this.#onResized()
  }

  #stopInput(why) {
    if (this.#inputStopped) return
    this.#endAwait('the input stopped')
    this.#inputStopped = true
    this.#discarding = false
    this.#wake?.()
    if (!this.#input) return
    this.#log('relay: stop the input:', why)
    this.#input.off('data', this.#onData)
    this.#input.pause()
    // Back to cooked: the command may keep running without the pty, and
    // Ctrl-C must then reach the launcher (which signals the command).
    this.#restoreRaw()
  }

  // Nothing is written to the master after this.
  #stopWriting(why) {
    this.#stopInput(why)
    this.#stopMaster()
  }

  #stopMaster() {
    this.#closed = true
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#queue = []
    this.#queued = 0
  }

  #outputError(e) {
    if (!this.#outputFailing) {
      this.#outputFailing = true
      this.#log('relay: writing to the terminal failed; output is dropped while it fails:', e.message)
    }
    this.#recheck()
  }

  #outputOk() {
    if (!this.#outputFailing) return
    this.#outputFailing = false
    this.#log('relay: writing to the terminal works again')
  }

  // Calls onTerminalLost now, or, within recheckMs of the last call, once
  // when recheckMs has passed: a terminal closed right after a check is not
  // missed for want of more output.
  #recheck() {
    if (this.#closing || this.#recheckTimer !== undefined) return
    const wait = this.#recheckedAt === undefined ? 0 : this.#recheckedAt + this.#recheckMs - performance.now()
    if (wait <= 0) {
      this.#recheckedAt = performance.now()
      this.#onTerminalLost(WHY_OUTPUT_FAILED)
      return
    }
    this.#recheckTimer = setTimeout(() => {
      this.#recheckTimer = undefined
      this.#recheckedAt = performance.now()
      this.#onTerminalLost(WHY_OUTPUT_FAILED)
    }, wait)
  }

  // Only in the foreground. In the background the terminal belongs to the
  // outer shell, and the launcher put it back before it stopped.
  #restoreRaw() {
    if (!this.#raw || !this.#input) return
    if (!this.#isForeground()) return
    this.#raw = false
    try {
      this.#input.setRawMode(false)
    } catch {}
  }
}

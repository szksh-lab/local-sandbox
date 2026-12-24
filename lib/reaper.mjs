// The launcher's side of the cleanup process (lib/reaper.pl, inside the
// sandbox). It talks over fd 3 of the command: reaper.pl writes "ready <pid>"
// (or "refused") before the command starts, reads "kill" when the command has
// ended, ends the processes of the sandbox and answers "done <rounds>" or
// "failed <rounds>".

const MAX_BUFFER = 4096
export const REPLY_TIMEOUT_MS = 5000

// What the lines read so far say. Only the first line may be "ready <pid>":
// a later one is not believed (a process in the sandbox can control
// reaper.pl), so the launcher never sends SIGCONT to another pid.
export function replyOf(lines) {
  const [first, second] = lines
  if (first === undefined) return { state: 'pending' }
  if (first === 'refused') return { state: 'refused' }
  const m = /^ready ([0-9]+)$/.exec(first)
  if (!m) return { state: 'unexpected' }
  const pid = Number(m[1])
  if (second === undefined) return { state: 'pending', pid }
  if (/^done [0-9]+$/.test(second)) return { state: 'done', pid }
  if (/^failed [0-9]+$/.test(second)) return { state: 'failed', pid }
  return { state: 'unexpected', pid }
}

// The warning for the user, or undefined when the processes were ended.
export function warningOf({ state, pid }, { closed = false, timeoutMs = REPLY_TIMEOUT_MS } = {}) {
  let reason
  switch (state) {
    case 'done':
      return undefined
    case 'refused':
      reason = 'the cleanup process could not confirm that it runs in this sandbox, and did nothing'
      break
    case 'failed':
      reason = 'the cleanup process could not end them within 3 seconds'
      break
    case 'unexpected':
      reason = 'the cleanup process gave an unexpected answer'
      break
    default:
      // Pending: closed without an answer, or timed out.
      if (closed) {
        reason = pid === undefined ? 'the cleanup process could not start, or ended before the command' : 'the cleanup process ended before it answered'
      } else {
        reason = `the cleanup process did not answer within ${Math.round(timeoutMs / 1000)} seconds`
      }
  }
  return `sandbox: warning: the processes left in the sandbox may still run: ${reason} (list them with sbx-ps)`
}

export class Reaper {
  // socket: child.stdio[3]. kill: process.kill (replaced in tests).
  constructor(socket, { log = () => {}, kill = process.kill.bind(process), timeoutMs = REPLY_TIMEOUT_MS } = {}) {
    this.socket = socket
    this.log = log
    this.kill = kill
    this.timeoutMs = timeoutMs
    this.lines = []
    this.buf = ''
    this.closed = false
    this.continued = false
    this.result = undefined
    this.onChange = undefined
    socket.setEncoding?.('utf8')
    socket.on('data', (d) => {
      this.buf += d
      if (this.buf.length > MAX_BUFFER) this.buf = this.buf.slice(0, MAX_BUFFER)
      let i
      while ((i = this.buf.indexOf('\n')) !== -1) {
        if (this.lines.length < 8) this.lines.push(this.buf.slice(0, i))
        this.buf = this.buf.slice(i + 1)
      }
      this.changed()
    })
    const onClose = () => {
      this.closed = true
      this.changed()
    }
    socket.on('error', (e) => {
      this.log('reaper: socket:', e.message)
      onClose()
    })
    socket.on('close', onClose)
    socket.on('end', onClose)
  }

  changed() {
    this.continueIfStopped()
    this.onChange?.()
  }

  // A process in the sandbox may have stopped it (SIGSTOP). Only before close:
  // afterwards the pid may belong to another process.
  continueIfStopped() {
    if (!this.reaping || this.continued || this.closed) return
    const { pid } = replyOf(this.lines)
    if (pid === undefined) return
    this.continued = true
    try {
      this.kill(pid, 'SIGCONT')
    } catch {}
  }

  // Ends the processes of the sandbox. Resolves to the warning, or undefined;
  // never rejects. A second call returns the first result.
  reap() {
    this.result ??= this.#reap().catch((e) => {
      this.log('reaper: error:', e.stack ?? e.message)
      return warningOf({ state: 'unexpected' }, {})
    })
    return this.result
  }

  async #reap() {
    this.reaping = true
    // Written even before "ready" is read: reaper.pl reads after writing it.
    if (!this.closed) {
      try {
        this.socket.write('kill\n')
      } catch {}
    }
    this.continueIfStopped()
    let timedOut = false
    await new Promise((resolve) => {
      const check = () => {
        const { state } = replyOf(this.lines)
        if (state !== 'pending' || this.closed) {
          clearTimeout(timer)
          this.onChange = undefined
          resolve()
        }
      }
      const timer = setTimeout(() => {
        timedOut = true
        this.onChange = undefined
        resolve()
      }, this.timeoutMs)
      this.onChange = check
      check()
    })
    const reply = replyOf(this.lines)
    this.log('reaper:', JSON.stringify(this.lines), 'closed', this.closed, 'timedOut', timedOut)
    try {
      this.socket.destroy()
    } catch {}
    return warningOf(reply, { closed: this.closed, timeoutMs: this.timeoutMs })
  }
}

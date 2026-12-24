// Linux: the launcher's side of the sockets to inner-session (the first
// process in the sandbox, see inner-session.c). What comes from them is not
// trusted: a process in the sandbox may control inner-session.
import os from 'node:os'

const MAX_HEAD = 16

// Items each ended with a NUL, as bubblewrap reads its options too.
export const nulEnded = (items) => Buffer.from(items.map((a) => `${a}\0`).join(''))

// Sends the paths to write below and the command, before any signal. Not on
// the command line: see inner-session.c.
export function sendCommand(socket, { writable, argv }) {
  for (const items of [writable, argv]) {
    const data = nulEnded(items)
    socket.write(Buffer.concat([Buffer.from(`${items.length} ${data.length}\n`), data]))
  }
}

// Signals for the command, whose pid means nothing outside the sandbox.
export function signalSender(socket, { log = () => {} } = {}) {
  let closed = false
  socket.on('error', (e) => log('control:', e.message))
  socket.on('close', () => (closed = true))
  return (sig) => {
    if (closed) return
    try {
      socket.write(`sig ${os.constants.signals[sig]}\n`)
    } catch (e) {
      log('control:', e.message)
    }
  }
}

// Answers signing requests, one at a time: "<length>\n<payload>", and the same
// back. sign(payload) resolves to the answer (an object). Anything unexpected
// closes the socket: signing fails from then on.
export function serveSigning(socket, sign, { maxBytes, log = () => {} }) {
  let buf = Buffer.alloc(0)
  let busy = false
  const stop = (why) => {
    log('sign:', why)
    socket.destroy()
  }
  const next = async () => {
    if (busy) return
    const i = buf.indexOf(10)
    if (i === -1 ? buf.length > MAX_HEAD : i > MAX_HEAD) return stop('unexpected data from the sandbox')
    if (i === -1) return
    const head = buf.toString('latin1', 0, i)
    if (!/^[0-9]+$/.test(head) || Number(head) > maxBytes) return stop('an unexpected length from the sandbox')
    const end = i + 1 + Number(head)
    if (buf.length < end) return
    const payload = Buffer.from(buf.subarray(i + 1, end))
    buf = buf.subarray(end)
    busy = true
    let answer
    try {
      answer = await sign(payload)
    } catch (e) {
      log('sign:', e.message)
      answer = { code: 1 }
    }
    busy = false
    if (socket.destroyed) return
    const out = Buffer.from(JSON.stringify(answer))
    socket.write(Buffer.concat([Buffer.from(`${out.length}\n`), out]))
    next()
  }
  socket.on('data', (d) => {
    // One request is answered before the next is sent.
    if (buf.length + d.length > 2 * maxBytes) return stop('too much data from the sandbox')
    buf = Buffer.concat([buf, d])
    next()
  })
  socket.on('error', (e) => log('sign:', e.message))
}

// The pty the launcher gives the sandbox when sclaude / sbx run interactively
// (outside the sandbox). The sandbox gets only this pty, never the user's
// terminal, and when the command ends the pty goes with it: processes left
// in the sandbox cannot read or write the user's terminal.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

export const PTY_PATH = /^\/dev\/ttys[0-9]+$/

// node-pty's prebuilt native module. Only open() and resize() are used: its
// spawn needs spawn-helper, which is not shipped. The executable loads the copy
// in lib/ (scripts/build.sh), the source tree the one in node_modules.
export function nativePath(srcDir) {
  return path.join(srcDir, 'node_modules/node-pty/prebuilds', `darwin-${process.arch}`, 'pty.node')
}

export function loadNative(file) {
  return createRequire(import.meta.url)(file)
}

// Whether the process is in the foreground process group of its terminal.
// Node has no tcgetpgrp. Anything unexpected is "no".
export function isForeground(pid) {
  const r = spawnSync('/bin/ps', ['-o', 'pgid=,tpgid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  if (r.status !== 0) return false
  return foregroundOf(r.stdout)
}

export function foregroundOf(psOutput) {
  const m = /^\s*([0-9]+)\s+([0-9]+)\s*$/.exec(psOutput)
  return m !== null && Number(m[1]) > 0 && m[1] === m[2]
}

// Open a pty. The native open makes both sides O_NONBLOCK, which programs in
// the sandbox would see on their stdin (EAGAIN on read): the slave is opened
// again by its path (blocking) and the native one closed. The launcher is not
// a session leader, so it does not take the pty as its controlling terminal.
export function openPty(native, { cols, rows }) {
  const t = native.open(cols, rows)
  try {
    if (!PTY_PATH.test(t.pty)) throw new Error(`unexpected pty: ${t.pty}`)
    const slave = fs.openSync(t.pty, 'r+')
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
  if (r.status !== 0 || !/^gfmt1(:[A-Za-z0-9]+=[0-9a-fA-F]+)+$/.test(saved)) {
    throw new Error('cannot read the settings of the terminal (stty -g)')
  }
  const w = spawnSync('/bin/stty', [saved], { stdio: [slave, 'ignore', 'ignore'] })
  if (w.status !== 0) throw new Error('cannot set the settings of the pty (stty)')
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

// Relays the user's terminal and the pty: keys to the master, the master's
// output to the terminal, and the terminal's size to the pty.
//
// Writes to the master are queued and written with fs.write: on EAGAIN they
// are retried later. The master is O_NONBLOCK, and net.Socket / fs.writeSync
// would spin on EAGAIN and stop the event loop (node-pty avoids them for the
// same reason). Reads are fs.read with the same retry: Bun's tty.ReadStream
// closes itself on the first EAGAIN. After close() nothing is read or written:
// the fd number may be reused.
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
  #outputBroken = false
  #raw = false
  #ended
  #idle
  #onData = (d) => this.#enqueue(d)
  #onInputEnd = () => this.#stopInput('end of the terminal input')
  #onInputError = (e) => this.#stopInput(`terminal input: ${e.message}`)
  #onResize = () => this.#resize()
  #onExit = () => this.#restoreRaw()

  constructor({ native, master, input, output, log = () => {} }) {
    this.#native = native
    this.#master = master
    this.#input = input
    this.#output = output
    this.#log = log
  }

  start() {
    this.#ended = new Promise((resolve) => (this.#resolveEnded = resolve))
    this.#output.on('error', (e) => this.#outputError(e))
    this.#output.on('resize', this.#onResize)
    process.on('exit', this.#onExit)
    this.#input.on('error', this.#onInputError)
    this.#input.on('end', this.#onInputEnd)
    try {
      this.#input.setRawMode(true)
      this.#raw = true
    } catch (e) {
      this.#log('relay: cannot set raw mode:', e.message)
    }
    this.#input.on('data', this.#onData)
    this.#input.resume()
    this.#read()
  }

  #read() {
    this.#readTimer = undefined
    if (this.#readDone || this.#reading) return
    this.#reading = true
    fs.read(this.#master, this.#buf, 0, this.#buf.length, null, (err, n) => {
      this.#reading = false
      if (this.#readDone) {
        this.#settle()
        return
      }
      if (err?.code === 'EAGAIN') {
        this.#readTimer = setTimeout(() => this.#read(), this.#readWait)
        this.#readWait = Math.min(this.#readWait * 2, READ_MAX_MS)
        return
      }
      if (err || n === 0) {
        this.#endRead(err ? `pty: ${err.message}` : 'end of the pty')
        return
      }
      this.#readWait = READ_MIN_MS
      this.#show(Buffer.from(this.#buf.subarray(0, n)))
    })
  }

  // Write the output to the terminal, then read more: a slow terminal slows
  // the command down instead of filling the memory.
  #show(d) {
    if (!this.#outputBroken) {
      try {
        if (this.#output.write(d) === false) {
          const next = () => {
            this.#output.off('drain', next)
            this.#output.off('error', next)
            this.#read()
          }
          this.#output.on('drain', next)
          this.#output.on('error', next)
          return
        }
      } catch (e) {
        this.#outputError(e)
      }
    }
    this.#read()
  }

  #endRead(why) {
    this.#readDone = true
    clearTimeout(this.#readTimer)
    this.#readTimer = undefined
    this.#stopWriting(why)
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

  // Stop relaying, wait for a write in flight, then close the master.
  close() {
    this.#closing ??= this.#close()
    return this.#closing
  }

  async #close() {
    this.#endRead('closing')
    this.#output.off('resize', this.#onResize)
    if (this.#reading || this.#writing) await new Promise((resolve) => (this.#idle = resolve))
    try {
      fs.closeSync(this.#master)
    } catch {}
    this.#restoreRaw()
    process.off('exit', this.#onExit)
  }

  #enqueue(d) {
    if (this.#closed || this.#inputStopped) return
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
        this.#stopInput(`pty: ${err.message}`)
        return
      }
      if (n < buf.length) this.#queue[0] = buf.subarray(n)
      else this.#queue.shift()
      this.#queued -= n
      if (this.#queued < QUEUE_LOW && !this.#inputStopped) this.#input.resume()
      this.#pump()
    })
  }

  #resize() {
    if (this.#closed) return
    const { columns, rows } = this.#output
    if (!columns || !rows) return
    try {
      this.#native.resize(this.#master, columns, rows)
    } catch (e) {
      this.#log('relay: resize:', e.message)
    }
  }

  #stopInput(why) {
    if (this.#inputStopped) return
    this.#inputStopped = true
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
    this.#closed = true
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#queue = []
    this.#queued = 0
  }

  #outputError(e) {
    if (this.#outputBroken) return
    this.#outputBroken = true
    this.#log('relay: the terminal output failed; output is dropped:', e.message)
  }

  #restoreRaw() {
    if (!this.#raw) return
    this.#raw = false
    try {
      this.#input.setRawMode(false)
    } catch {}
  }
}

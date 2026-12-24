import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Relay, foregroundOf, loadNative, openPty, ptyStdio } from '../lib/pty.mjs'

const srcDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

test('ptyStdio gives the pty to stdin and stdout, and to stderr only if it is a terminal', () => {
  assert.deepEqual(ptyStdio(true, 9), [9, 9, 9])
  assert.deepEqual(ptyStdio(false, 9), [9, 9, 'inherit'])
})

test('foregroundOf compares the process group with the terminal foreground group', () => {
  assert.equal(foregroundOf('  123   123\n'), true)
  assert.equal(foregroundOf('  123   456\n'), false)
  // No controlling terminal: tpgid is 0.
  assert.equal(foregroundOf('  123     0\n'), false)
  assert.equal(foregroundOf(''), false)
  assert.equal(foregroundOf('0 0'), false)
})

// A stand-in for the user's terminal: stdin (pause, resume), stdout (write,
// resize, its size) and the mode (raw or not, the foreground).
class FakeInput extends EventEmitter {
  paused = true
  pause() {
    this.paused = true
  }
  resume() {
    this.paused = false
  }
}
class FakeOutput extends EventEmitter {
  chunks = []
  columns = 100
  rows = 30
  // The size of the terminal now, which columns and rows show only after
  // _refreshSize (as node's tty.WriteStream).
  real = undefined
  write(d) {
    this.chunks.push(Buffer.from(d))
    return true
  }
  _refreshSize() {
    if (this.real) [this.columns, this.rows] = this.real
  }
  text() {
    return Buffer.concat(this.chunks).toString()
  }
}
class FakeTerm {
  foreground = true
  // 'raw' and 'restore', in order.
  calls = []
  save() {
    return 'gfmt1:saved=1'
  }
  setRaw() {
    this.calls.push('raw')
    return true
  }
  restore(saved) {
    assert.equal(saved, 'gfmt1:saved=1')
    this.calls.push('restore')
    return true
  }
  isForeground() {
    return this.foreground
  }
}

function run(script, { foreground = true } = {}) {
  const native = loadNative(srcDir)
  const pty = openPty(native, { cols: 90, rows: 25 })
  const stdin = new FakeInput()
  const stdout = new FakeOutput()
  const term = new FakeTerm()
  term.foreground = foreground
  const relay = new Relay({ native, master: pty.master, input: stdin, output: stdout, term })
  const child = spawn('/bin/bash', ['-c', script], { stdio: ptyStdio(true, pty.slave), detached: true })
  fs.closeSync(pty.slave)
  return { stdin, stdout, term, relay, child }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const exitOf = (child) => new Promise((resolve) => child.on('exit', resolve))

test('relays input and output through a pty that is the controlling terminal', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, term, relay, child } = run('tty >/dev/null && echo tty-ok; [ -t 0 ] && [ -t 1 ] && echo isatty; read x; echo "got:$x"; stty size')
  relay.start()
  setTimeout(() => stdin.emit('data', Buffer.from('hello\n')), 200)
  const code = await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  await relay.close()
  assert.equal(code, 0)
  const out = stdout.text()
  assert.match(out, /tty-ok/)
  assert.match(out, /isatty/)
  assert.match(out, /got:hello/)
  // The size of the terminal (100x30), given when the relay starts.
  assert.match(out, /30 100/)
  assert.deepEqual(term.calls, ['raw', 'restore'])
})

test('Ctrl-C through the pty signals the command', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, relay, child } = run('trap "exit 7" INT; sleep 5 & wait')
  relay.start()
  setTimeout(() => stdin.emit('data', Buffer.from('\x03')), 300)
  const code = await new Promise((resolve) => child.on('exit', resolve))
  await relay.close()
  assert.equal(code, 7)
})

test('resizes the pty with the terminal', { skip: process.platform !== 'darwin' }, async () => {
  const { stdout, relay, child } = run('trap "stty size; exit 0" WINCH; sleep 5 & wait')
  relay.start()
  setTimeout(() => {
    stdout.columns = 50
    stdout.rows = 20
    stdout.emit('resize')
  }, 300)
  const code = await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  await relay.close()
  assert.equal(code, 0)
  assert.match(stdout.text(), /20 50/)
})

test('a large paste is relayed to a program that reads it late', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, relay, child } = run('stty raw -echo; sleep 1; head -c 300000 | wc -c')
  relay.start()
  setTimeout(() => stdin.emit('data', Buffer.alloc(300000, 'a')), 200)
  // The event loop keeps running while the master is full.
  let ticks = 0
  const timer = setInterval(() => ticks++, 50)
  const code = await new Promise((resolve) => child.on('exit', resolve))
  clearInterval(timer)
  await relay.waitEnd(1000)
  await relay.close()
  assert.equal(code, 0)
  assert.match(stdout.text(), /300000/)
  assert.ok(ticks > 5)
})

test('the terminal leaves raw mode when the command lets the pty go but keeps running', { skip: process.platform !== 'darwin' }, async () => {
  const { term, relay, child } = run('exec </dev/null >/dev/null 2>&1; sleep 1')
  relay.start()
  await relay.waitEnd(1000)
  // The pty ended while the command still runs.
  assert.equal(child.exitCode, null)
  assert.deepEqual(term.calls, ['raw', 'restore'])
  await new Promise((resolve) => child.on('exit', resolve))
  await relay.close()
  assert.deepEqual(term.calls, ['raw', 'restore'])
})

test('suspend holds the keys and leaves raw mode; resume sends them and the new size', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, term, relay, child } = run('read x; echo "got:$x"; stty size')
  relay.start()
  relay.suspend()
  assert.equal(relay.suspended, true)
  assert.equal(stdin.paused, true)
  assert.deepEqual(term.calls, ['raw', 'restore'])
  // A key read before suspend would be queued; one emitted now has no listener.
  stdin.emit('data', Buffer.from('lost\n'))
  // The terminal was resized while the launcher was stopped (no resize event).
  stdout.real = [70, 22]
  await sleep(100)
  assert.equal(relay.resume(), true)
  assert.equal(relay.suspended, false)
  assert.equal(stdin.paused, false)
  stdin.emit('data', Buffer.from('kept\n'))
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  const out = stdout.text()
  assert.match(out, /got:kept/)
  assert.doesNotMatch(out, /lost/)
  assert.match(out, /22 70/)
  assert.deepEqual(term.calls, ['raw', 'restore', 'raw', 'restore'])
})

test('resume twice relays each key once', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, relay, child } = run('read x; echo "got:$x"')
  relay.start()
  relay.suspend()
  assert.equal(relay.resume(), true)
  assert.equal(relay.resume(), true)
  stdin.emit('data', Buffer.from('ab\n'))
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  assert.match(stdout.text(), /got:ab\r?\n/)
})

test('queued keys keep going to the pty while suspended, without reading the terminal', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, relay, child } = run('stty raw -echo; sleep 1; head -c 300000 | wc -c')
  relay.start()
  // After stty raw: a line of the cooked mode holds only 1024 bytes.
  await sleep(200)
  stdin.emit('data', Buffer.alloc(300000, 'a'))
  relay.suspend()
  // The queue flows into the pty, but stdin stays paused.
  const timer = setInterval(() => assert.equal(stdin.paused, true), 20)
  await exitOf(child)
  clearInterval(timer)
  await relay.waitEnd(1000)
  await relay.close()
  assert.match(stdout.text(), /300000/)
})

test('in the background the relay starts with the input held and the terminal as it is', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, term, relay, child } = run('read -t 2 x; echo "got:${x:-none}"', { foreground: false })
  relay.start()
  assert.equal(relay.suspended, true)
  assert.equal(stdin.paused, true)
  // resume() needs the foreground.
  assert.equal(relay.resume(), false)
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  assert.match(stdout.text(), /got:none/)
  assert.deepEqual(term.calls, [])
})

test('drain waits until the output is quiet, at most a moment', { skip: process.platform !== 'darwin' }, async () => {
  const { stdout, relay, child } = run('echo first; sleep 0.05; echo second; sleep 2')
  relay.start()
  await sleep(10)
  const t = Date.now()
  await relay.drain()
  assert.ok(Date.now() - t <= 400)
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.close()
  assert.match(stdout.text(), /first/)
})

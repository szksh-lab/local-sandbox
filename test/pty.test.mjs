import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Relay, foregroundOf, loadNative, nativePath, openPty, ptyStdio } from '../lib/pty.mjs'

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

// A stand-in for the user's terminal: stdin (setRawMode) and stdout (write, resize).
class FakeInput extends EventEmitter {
  raw = []
  setRawMode(v) {
    this.raw.push(v)
  }
  pause() {}
  resume() {}
}
class FakeOutput extends EventEmitter {
  chunks = []
  columns = 100
  rows = 30
  write(d) {
    this.chunks.push(Buffer.from(d))
    return true
  }
  text() {
    return Buffer.concat(this.chunks).toString()
  }
}

function run(script, { input = [] } = {}) {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 90, rows: 25 })
  const stdin = new FakeInput()
  const stdout = new FakeOutput()
  const relay = new Relay({ native, master: pty.master, input: stdin, output: stdout })
  const child = spawn('/bin/bash', ['-c', script], { stdio: ptyStdio(true, pty.slave), detached: true })
  fs.closeSync(pty.slave)
  return { stdin, stdout, relay, child }
}

test('relays input and output through a pty that is the controlling terminal', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, relay, child } = run('tty >/dev/null && echo tty-ok; [ -t 0 ] && [ -t 1 ] && echo isatty; read x; echo "got:$x"; stty size')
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
  assert.match(out, /25 90/)
  assert.deepEqual(stdin.raw, [true, false])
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
  const { stdin, relay, child } = run('exec </dev/null >/dev/null 2>&1; sleep 1')
  relay.start()
  await relay.waitEnd(1000)
  // The pty ended while the command still runs.
  assert.equal(child.exitCode, null)
  assert.deepEqual(stdin.raw, [true, false])
  await new Promise((resolve) => child.on('exit', resolve))
  await relay.close()
  assert.deepEqual(stdin.raw, [true, false])
})

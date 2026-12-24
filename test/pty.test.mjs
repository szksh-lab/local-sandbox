import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TermFilter } from '../lib/term-filter.mjs'
import { makeTmpdir } from './tmpdir.mjs'
import { WHY_INPUT_END, WHY_OUTPUT_FAILED } from '../lib/hangup.mjs'
import { Relay, checkTerminal, foregroundOf, isForegroundAsync, loadNative, mayWriteTerminal, nativePath, nonPtyPlan, openPty, ptyStdio, readSize, readTostop, setOutputOnly, tostopOf } from '../lib/pty.mjs'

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

test('tostopOf reads tostop in the output of stty -a', () => {
  const lflags = (t) => `speed 9600 baud; 24 rows; 80 columns;\nlflags: icanon isig iexten echo echoe -echok echoke -echonl echoctl\n\t-echoprt -altwerase -noflsh ${t} -flusho pendin -nokerninfo\n\t-extproc\niflags: -istrip icrnl\n`
  assert.equal(tostopOf(lflags('tostop')), true)
  assert.equal(tostopOf(lflags('-tostop')), false)
  assert.equal(tostopOf('lflags: icanon isig\n'), undefined)
  assert.equal(tostopOf(''), undefined)
  assert.equal(tostopOf(undefined), undefined)
})

test('mayWriteTerminal: not a terminal or the foreground, or the background with -tostop', () => {
  const never = () => assert.fail('not asked')
  assert.equal(mayWriteTerminal({ isTTY: false, isForeground: never, readTostop: never }), true)
  assert.equal(mayWriteTerminal({ isTTY: true, isForeground: () => true, readTostop: never }), true)
  assert.equal(mayWriteTerminal({ isTTY: true, isForeground: () => false, readTostop: () => false }), true)
  assert.equal(mayWriteTerminal({ isTTY: true, isForeground: () => false, readTostop: () => true }), false)
  // The settings cannot be read: being stopped is worse than a lost line.
  assert.equal(mayWriteTerminal({ isTTY: true, isForeground: () => false, readTostop: () => undefined }), false)
})

test('readTostop reads tostop of the terminal on fd, and undefined for no terminal', { skip: process.platform !== 'darwin' }, () => {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 80, rows: 24 })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tostop-'))
  const file = fs.openSync(path.join(dir, 'f'), 'w')
  try {
    assert.equal(spawnSync('/bin/stty', ['tostop'], { stdio: [pty.slave, 'ignore', 'ignore'] }).status, 0)
    assert.equal(readTostop(pty.slave), true)
    assert.equal(spawnSync('/bin/stty', ['-tostop'], { stdio: [pty.slave, 'ignore', 'ignore'] }).status, 0)
    assert.equal(readTostop(pty.slave), false)
    // A write-only descriptor of the terminal (as `2>/dev/tty`).
    const wo = fs.openSync(pty.path, 'w')
    try {
      assert.equal(readTostop(wo), false)
    } finally {
      fs.closeSync(wo)
    }
    assert.equal(readTostop(file), undefined)
  } finally {
    fs.closeSync(file)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.closeSync(pty.slave)
    fs.closeSync(pty.master)
  }
})

test('readSize reads the size of the terminal on fd, and undefined for no terminal', { skip: process.platform !== 'darwin' }, () => {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 77, rows: 33 })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'size-'))
  const file = fs.openSync(path.join(dir, 'f'), 'w')
  try {
    assert.deepEqual(readSize(pty.slave), { rows: 33, columns: 77 })
    // A write-only descriptor of the terminal (as `2>/dev/tty`).
    const wo = fs.openSync(pty.path, 'w')
    try {
      assert.deepEqual(readSize(wo), { rows: 33, columns: 77 })
    } finally {
      fs.closeSync(wo)
    }
    assert.equal(readSize(file), undefined)
  } finally {
    fs.closeSync(file)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.closeSync(pty.slave)
    fs.closeSync(pty.master)
  }
})

// The launcher reads fd 1 or 2, which Bun cannot pass to a child as its
// stdin: read them in a child of the same runtime whose stdout and stderr
// are the terminal.
test('readSize reads fd 1 and 2', { skip: process.platform !== 'darwin' }, () => {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 77, rows: 33 })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'size-'))
  const wo = fs.openSync(pty.path, 'w')
  try {
    const out = path.join(dir, 'out')
    const child = path.join(dir, 'child.mjs')
    fs.writeFileSync(child, `import fs from 'node:fs'
const { readSize } = await import(${JSON.stringify(pathToFileURL(path.join(srcDir, 'lib/pty.mjs')).href)})
fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify([readSize(1), readSize(2)]))
`)
    const r = spawnSync(process.execPath, [child], { stdio: ['ignore', pty.slave, wo], timeout: 10000 })
    assert.equal(r.status, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), [{ rows: 33, columns: 77 }, { rows: 33, columns: 77 }])
  } finally {
    fs.closeSync(wo)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.closeSync(pty.slave)
    fs.closeSync(pty.master)
  }
})

// A stand-in for the user's terminal: stdin (setRawMode) and stdout (write,
// resize). `term` of run(): whether the launcher is in the foreground, and the
// size the terminal has now (which may differ from stdout's, as after a stop).
class FakeInput extends EventEmitter {
  raw = []
  paused = true
  setRawMode(v) {
    this.raw.push(v)
  }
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
  // While set, writes fail with it (and nothing is written).
  fail
  // A slow terminal: each write's callback is called this many ms later, or
  // never if Infinity.
  delay
  writes = 0
  constructor({ delay } = {}) {
    super()
    this.delay = delay
  }
  write(d, cb) {
    this.writes++
    const err = this.fail
    if (!err) this.chunks.push(Buffer.from(d))
    // Like a stream, the callback is called later.
    if (cb && this.delay === undefined) process.nextTick(() => cb(err))
    else if (cb && this.delay !== Infinity) setTimeout(() => cb(err), this.delay)
    return !err
  }
  text() {
    return Buffer.concat(this.chunks).toString()
  }
}

function run(script, { foreground = true, delay } = {}) {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 90, rows: 25 })
  const stdin = new FakeInput()
  const stdout = new FakeOutput({ delay })
  const term = { foreground, size: undefined }
  const relay = new Relay({ native, master: pty.master, input: stdin, output: stdout, isForeground: () => term.foreground, readSize: () => term.size })
  const child = spawn('/bin/bash', ['-c', script], { stdio: ptyStdio(true, pty.slave), detached: true })
  fs.closeSync(pty.slave)
  return { stdin, stdout, term, relay, child }
}

const shq = (v) => `'${v.replaceAll("'", "'\\''")}'`
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const exitOf = (child) => new Promise((resolve) => child.on('exit', resolve))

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
  assert.deepEqual(stdin.raw, [false, true, false])
})

test('Ctrl-C through the pty signals the command', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, relay, child } = run('trap "exit 7" INT; echo ready; sleep 5 & wait')
  const exit = exitOf(child)
  relay.start()
  // After the trap: an earlier Ctrl-C would be lost.
  await until(() => stdout.text().includes('ready'))
  stdin.emit('data', Buffer.from('\x03'))
  const code = await exit
  await relay.close()
  assert.equal(code, 7)
})

test('resizes the pty with the terminal', { skip: process.platform !== 'darwin' }, async () => {
  const { stdout, relay, child } = run('trap "stty size; exit 0" WINCH; echo ready; sleep 5 & wait')
  const exit = exitOf(child)
  relay.start()
  // After the trap: an earlier SIGWINCH would be ignored.
  await until(() => stdout.text().includes('ready'))
  stdout.columns = 50
  stdout.rows = 20
  stdout.emit('resize')
  const code = await exit
  await relay.waitEnd(1000)
  await relay.close()
  assert.equal(code, 0)
  assert.match(stdout.text(), /20 50/)
})

test('a large paste is relayed to a program that reads it late', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, relay, child } = run('stty raw -echo; echo ready; sleep 1; head -c 300000 | wc -c')
  const exit = exitOf(child)
  relay.start()
  // After stty raw: a line of the cooked mode holds only 1024 bytes.
  await until(() => stdout.text().includes('ready'))
  // The event loop keeps running while the master is full. Counted from the
  // paste on, not while waiting for the command.
  let ticks = 0
  const timer = setInterval(() => ticks++, 50)
  stdin.emit('data', Buffer.alloc(300000, 'a'))
  const code = await exit
  clearInterval(timer)
  await relay.waitEnd(1000)
  await relay.close()
  assert.equal(code, 0)
  assert.match(stdout.text(), /300000/)
  assert.ok(ticks > 5)
})

// The command outlives the checks, and the test stops it: neither the wait for
// the end of the pty nor the check that the command still runs depends on how
// long the command lives. The wait is long for a loaded machine, and the test's
// timeout is longer than the wait (the default 5 s would cut it short and skip
// finally).
test('the terminal leaves raw mode when the command lets the pty go but keeps running', { skip: process.platform !== 'darwin', timeout: 20000 }, async () => {
  const { stdin, relay, child } = run('exec </dev/null >/dev/null 2>&1; exec sleep 60')
  const exited = exitOf(child)
  try {
    relay.start()
    // waitEnd also resolves on the timeout: stdin.raw tells whether the pty ended.
    await relay.waitEnd(10000)
    assert.deepEqual(stdin.raw, [false, true, false], 'the terminal did not leave raw mode within 10 s of the start')
    // The pty ended while the command still runs.
    assert.equal(child.exitCode, null)
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {}
    await exited
    await relay.close()
  }
  assert.deepEqual(stdin.raw, [false, true, false])
})

test('suspend holds the keys and leaves raw mode; resume relays them and the new size', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, term, relay, child } = run('read x; echo "got:$x"; stty size')
  relay.start()
  relay.suspend()
  assert.equal(relay.suspended, true)
  assert.equal(stdin.paused, true)
  assert.deepEqual(stdin.raw, [false, true, false])
  // No listener: a key now stays in the terminal (for the outer shell).
  stdin.emit('data', Buffer.from('lost\n'))
  // The terminal was resized while the launcher was stopped (no resize event).
  term.size = { columns: 70, rows: 22 }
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
  assert.deepEqual(stdin.raw, [false, true, false, false, true, false])
})

test('refresh makes the terminal raw again and passes the new size, while relaying in the foreground', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, term, relay, child } = run('read x; echo "got:$x"; stty size')
  relay.start()
  assert.deepEqual(stdin.raw, [false, true])
  // Stopped from outside and continued: the outer shell may have made the
  // terminal cooked and resized it, while the relay still relays.
  term.size = { columns: 61, rows: 19 }
  relay.refresh()
  // false first: node and Bun skip a switch to the mode they set last.
  assert.deepEqual(stdin.raw, [false, true, false, true])
  assert.equal(relay.suspended, false)
  stdin.emit('data', Buffer.from('k\n'))
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  const out = stdout.text()
  assert.match(out, /got:k/)
  assert.match(out, /19 61/)
})

test('refresh does nothing while suspended, in the background, or after the input stopped', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, term, relay, child } = run('sleep 0.3')
  relay.start()
  relay.suspend()
  const n = stdin.raw.length
  relay.refresh()
  assert.equal(stdin.raw.length, n)
  assert.equal(relay.suspended, true)
  assert.equal(relay.resume(), true)
  term.foreground = false
  relay.refresh()
  assert.equal(stdin.raw.length, n + 2)
  term.foreground = true
  stdin.emit('end')
  const m = stdin.raw.length
  relay.refresh()
  assert.equal(stdin.raw.length, m)
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
})

test('resume after a suspend in the background makes the terminal raw again', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, term, relay, child } = run('sleep 0.3')
  relay.start()
  // bg after a stop from outside: the terminal is left to the outer shell,
  // and node or Bun still thinks it is raw.
  term.foreground = false
  relay.suspend()
  assert.deepEqual(stdin.raw, [false, true])
  term.foreground = true
  assert.equal(relay.resume(), true)
  assert.deepEqual(stdin.raw, [false, true, false, true])
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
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
  const { stdin, stdout, relay, child } = run('stty raw -echo; echo ready; sleep 1; head -c 300000 | wc -c')
  relay.start()
  // After stty raw: a line of the cooked mode holds only 1024 bytes.
  await until(() => stdout.text().includes('ready'))
  stdin.emit('data', Buffer.alloc(300000, 'a'))
  relay.suspend()
  // The queue flows into the pty, but stdin stays paused.
  let resumed = false
  const timer = setInterval(() => (resumed ||= !stdin.paused), 20)
  await exitOf(child)
  clearInterval(timer)
  await relay.waitEnd(1000)
  await relay.close()
  assert.equal(resumed, false)
  assert.match(stdout.text(), /300000/)
})

test('in the background the relay starts with the input held and the terminal as it is', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, stdout, relay, child } = run('read -t 2 x; echo "got:${x:-none}"', { foreground: false })
  relay.start()
  assert.equal(relay.suspended, true)
  assert.equal(stdin.paused, true)
  // resume() needs the foreground.
  assert.equal(relay.resume(), false)
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  assert.match(stdout.text(), /got:none/)
  assert.deepEqual(stdin.raw, [])
})

test('the terminal mode is not changed in the background, where the outer shell has it', { skip: process.platform !== 'darwin' }, async () => {
  const { stdin, term, relay, child } = run('sleep 0.3')
  relay.start()
  term.foreground = false
  relay.suspend()
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  assert.deepEqual(stdin.raw, [false, true])
})

test('drain waits while output keeps coming, until it is quiet', { skip: process.platform !== 'darwin' }, async () => {
  // Output every 5 ms for 200 ms, then nothing. A timer of the runtime, not
  // a process per line: a gap over QUIET_MS would end the drain rightly.
  const writer = `const t = Date.now(); const i = setInterval(() => { console.log('tick'); if (Date.now() - t > 200) { clearInterval(i); console.log('last') } }, 5)`
  const { stdout, relay, child } = run(`${shq(process.execPath)} -e ${shq(writer)}; sleep 2`)
  relay.start()
  // From the first output on.
  while (!stdout.text().includes('tick')) await sleep(2)
  const t = Date.now()
  await relay.drain()
  const took = Date.now() - t
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.close()
  assert.ok(took >= 60, `drain returned after ${took} ms, while output still came`)
  assert.ok(took <= 400, `drain took ${took} ms`)
  assert.match(stdout.text(), /last/)
})

test('drain returns after a moment when the output never stops', { skip: process.platform !== 'darwin' }, async () => {
  // A timer of the runtime, not a process per line: a gap over QUIET_MS would
  // end the drain rightly. exec: SIGKILL ends the writer too.
  const writer = "setInterval(() => console.log('x'), 5)"
  const { stdout, relay, child } = run(`exec ${shq(process.execPath)} -e ${shq(writer)}`)
  relay.start()
  // From the first output on: before it, the pty is quiet.
  await until(() => stdout.text().includes('x'))
  const t = Date.now()
  await relay.drain()
  const took = Date.now() - t
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.close()
  assert.ok(took >= 150 && took <= 400, `drain took ${took} ms`)
})

test('drain waits while the output is being written to a slow terminal', { skip: process.platform !== 'darwin' }, async () => {
  // 2000 bytes and END at once, then nothing. The pty is read 1024 bytes at a
  // time, and the next read waits for the write: two writes of 40 ms each.
  const { stdout, relay, child } = run(`stty -opost; head -c 2000 /dev/zero | tr '\\0' x; echo END; sleep 2`, { delay: 40 })
  relay.start()
  while (!stdout.text().includes('x')) await sleep(2)
  const t = Date.now()
  await relay.drain()
  const took = Date.now() - t
  const out = stdout.text()
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.close()
  assert.match(out, /END/, `drain returned after ${took} ms, before the output was written`)
  assert.ok(took <= 400, `drain took ${took} ms`)
})

test('drain counts the quiet moment from the end of the last write to the terminal', { skip: process.platform !== 'darwin' }, async () => {
  // One write of 40 ms, then nothing: the drain ends QUIET_MS after the
  // write, not when it ends (the pty is read again only then).
  const { stdout, relay, child } = run('echo x; sleep 2', { delay: 40 })
  relay.start()
  while (!stdout.text().includes('x')) await sleep(2)
  const t = Date.now()
  await relay.drain()
  const took = Date.now() - t
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.close()
  assert.ok(took >= 50 && took <= 400, `drain took ${took} ms`)
})

test('drain returns after a moment when a write to the terminal never ends', { skip: process.platform !== 'darwin' }, async () => {
  const { stdout, relay, child } = run('echo x; sleep 2', { delay: Infinity })
  relay.start()
  while (!stdout.text().includes('x')) await sleep(2)
  const t = Date.now()
  await relay.drain()
  const took = Date.now() - t
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.close()
  assert.ok(took >= 150 && took <= 400, `drain took ${took} ms`)
})

test('isForegroundAsync reads ps, and is false when ps fails or takes too long', async () => {
  const dir = makeTmpdir('fg-')
  {
    const ps = (name, body) => {
      const p = path.join(dir, name)
      fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
      return p
    }
    assert.equal(await isForegroundAsync(1, { ps: ps('fg', 'echo " 42 42"') }), true)
    assert.equal(await isForegroundAsync(1, { ps: ps('bg', 'echo " 42 7"') }), false)
    assert.equal(await isForegroundAsync(1, { ps: ps('fail', 'echo " 42 42"; exit 1') }), false)
    assert.equal(await isForegroundAsync(1, { ps: path.join(dir, 'missing') }), false)
    const t = Date.now()
    assert.equal(await isForegroundAsync(1, { ps: ps('slow', 'exec sleep 5'), timeoutMs: 100 }), false)
    assert.ok(Date.now() - t < 1000)
    // ps runs in a process group of its own: another Ctrl-Z does not stop it.
    assert.equal(await isForegroundAsync(1, { ps: ps('pgid', `[ "$(ps -o pgid= -p $$ | tr -d ' ')" = "$$" ] && echo " 1 1"`) }), true)
  }
})

test('nonPtyPlan gives /dev/null for a terminal stdin and output ptys for terminal outputs', () => {
  const t = (rdev) => ({ isTTY: true, rdev })
  const no = { isTTY: false }
  // sbx make & (all on one terminal): one pty for stdout and stderr.
  assert.deepEqual(nonPtyPlan({ stdin: t(5), stdout: t(5), stderr: t(5) }), { stdin: 'ignore', stdout: 0, stderr: 0, ptys: [{ fd: 1 }] })
  // sbx git log | less: stderr alone, relayed to the launcher's stderr.
  assert.deepEqual(nonPtyPlan({ stdin: t(5), stdout: no, stderr: t(5) }), { stdin: 'ignore', stdout: 'inherit', stderr: 0, ptys: [{ fd: 2 }] })
  // echo x | sbx cmd
  assert.deepEqual(nonPtyPlan({ stdin: no, stdout: t(5), stderr: t(5) }), { stdin: 'inherit', stdout: 0, stderr: 0, ptys: [{ fd: 1 }] })
  // stderr on another terminal: a pty each.
  assert.deepEqual(nonPtyPlan({ stdin: no, stdout: t(5), stderr: t(6) }), { stdin: 'inherit', stdout: 0, stderr: 1, ptys: [{ fd: 1 }, { fd: 2 }] })
  // No terminal: no pty.
  assert.deepEqual(nonPtyPlan({ stdin: no, stdout: no, stderr: no }), { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', ptys: [] })
  assert.deepEqual(nonPtyPlan({ stdin: t(5), stdout: no, stderr: no }), { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', ptys: [] })
})

function runOutput(script, { size = { columns: 90, rows: 25 }, onResize, filter, delay, mayWriteRestore } = {}) {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: size.columns, rows: size.rows, mode: 'w' })
  setOutputOnly(pty.slave)
  const stdout = new FakeOutput({ delay })
  const relay = new Relay({ native, master: pty.master, output: stdout, size, onResize, filter, mayWriteRestore })
  const child = spawn('/bin/bash', ['-c', script], { stdio: ['ignore', pty.slave, pty.slave], detached: true })
  fs.closeSync(pty.slave)
  return { stdout, relay, child }
}

test('an output pty passes the bytes as they are, cannot be read, and is no controlling terminal', { skip: process.platform !== 'darwin' }, async () => {
  const { stdout, relay, child } = runOutput(
    '[ -t 1 ] && echo isatty; stty size <&1; printf "a\\nb\\n"; read -t 1 x <&2 || echo read-failed; (exec 3</dev/tty) 2>/dev/null || echo no-ctty',
  )
  relay.start()
  const code = await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  // Without input, ending the pty and closing do not touch an input.
  await relay.close()
  assert.equal(code, 0)
  const out = stdout.text()
  assert.match(out, /isatty\n/)
  assert.match(out, /25 90\n/)
  assert.match(out, /a\nb\n/)
  assert.doesNotMatch(out, /\r/)
  assert.match(out, /read-failed/)
  assert.match(out, /no-ctty/)
})

test('an output pty is resized, and onResize is called only when the size changes', { skip: process.platform !== 'darwin' }, async () => {
  let resized = 0
  const { stdout, relay, child } = runOutput('sleep 0.6; stty size <&1', { onResize: () => resized++ })
  relay.start()
  relay.resize({ columns: 90, rows: 25 })
  assert.equal(resized, 0)
  stdout.columns = 50
  stdout.rows = 20
  stdout.emit('resize')
  assert.equal(resized, 1)
  relay.resize({ columns: 50, rows: 20 })
  assert.equal(resized, 1)
  const code = await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  await relay.close()
  assert.equal(code, 0)
  assert.match(stdout.text(), /20 50/)
})

test('an output pty with a filter writes only what the filter passes', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  // A query, colored text, and an OSC split by a pause (two reads), never ended.
  const { stdout, relay, child } = runOutput("printf 'a\\033[6nb\\033[31mc\\033[m\\n\\033]0;'; sleep 0.2; printf 'title\\n'", { filter })
  relay.start()
  const code = await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  await relay.close()
  assert.equal(code, 0)
  assert.equal(stdout.text(), 'ab\x1b[31mc\x1b[m\n')
  assert.deepEqual(filter.stats(), { count: 2, samples: ['\\x1B[6n', '\\x1B]0;title\\x0A'] })
})

test('an output pty with a filter ends a link the command left open, once, with the output', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  const { stdout, relay, child } = runOutput("printf 'a\\033]8;;https://example.com/\\033\\\\link'", { filter })
  relay.start()
  const code = await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  // Closing after the end of the pty (as the launcher does) writes it no more.
  await relay.close()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(code, 0)
  assert.equal(stdout.text(), 'a\x1b]8;;https://example.com/\x1b\\link\x1b]8;;\x1b\\')
})

test('an output pty with a filter ends a link left open while the command runs, and not again when closed', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  const { stdout, relay, child } = runOutput("printf '\\033]8;;https://example.com/\\033\\\\link'; sleep 5", { filter })
  relay.start()
  while (!stdout.text().includes('link')) await new Promise((resolve) => setTimeout(resolve, 10))
  // Ended with the output, while the command still runs (beside the outer
  // shell, or stopped with Ctrl-Z).
  assert.equal(stdout.text(), '\x1b]8;;https://example.com/\x1b\\link\x1b]8;;\x1b\\')
  // The launcher closes while a process still holds the output pty.
  await relay.close()
  await new Promise((resolve) => setImmediate(resolve))
  process.kill(-child.pid, 'SIGKILL')
  assert.equal(stdout.text(), '\x1b]8;;https://example.com/\x1b\\link\x1b]8;;\x1b\\')
})

const ALL_BACK = '\x1b]8;;\x1b\\\x1b[0m\x1b[?25h\x1b(B\x1b[?7h'
const ALL_STATES = ['link', 'sgr', 'cursor', 'charset', 'autowrap']

test('an output pty with a filter sets back the states the command left changed when it is closed', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  const { stdout, relay, child } = runOutput("printf 'a\\033[31mb'", { filter })
  relay.start()
  const code = await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  assert.deepEqual(await relay.close(), { restored: ['sgr'], error: undefined })
  assert.equal(code, 0)
  assert.equal(stdout.text(), 'a\x1b[31mb\x1b[0m')
  // Closing again writes nothing more.
  assert.deepEqual(await relay.close(), { restored: ['sgr'], error: undefined })
  assert.equal(stdout.text(), 'a\x1b[31mb\x1b[0m')
})

test('an output pty with a filter does not set the states back when mayWriteRestore says no', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  let asked = 0
  const mayWriteRestore = () => {
    asked++
    return false
  }
  const { stdout, relay, child } = runOutput("printf 'a\\033[31mb'", { filter, mayWriteRestore })
  relay.start()
  const code = await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  assert.deepEqual(await relay.close(), { restored: ['sgr'], skipped: true })
  assert.equal(code, 0)
  assert.equal(stdout.text(), 'a\x1b[31mb')
  assert.equal(asked, 1)
})

test('an output pty with a filter does not ask mayWriteRestore when there is nothing to set back', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  const { stdout, relay, child } = runOutput("printf 'a\\n'", { filter, mayWriteRestore: () => assert.fail('not asked') })
  relay.start()
  await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  assert.deepEqual(await relay.close(), { restored: [] })
  assert.equal(stdout.text(), 'a\n')
})

test('an output pty with a filter writes nothing more when the command set the states back', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  const { stdout, relay, child } = runOutput("printf '\\033[?25l\\033[31mb\\033[m\\033[?25h'", { filter })
  relay.start()
  await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  assert.deepEqual(await relay.close(), { restored: [] })
  assert.equal(stdout.text(), '\x1b[?25l\x1b[31mb\x1b[m\x1b[?25h')
})

test('an output pty with a filter waits for a write in flight before setting back, and its failure counts', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  // The write of the output fails, after a while; what sets the color back is in it.
  const { stdout, relay, child } = runOutput("printf '\\033[31mb\\033[0m'; sleep 5", { filter, delay: 300 })
  stdout.fail = eio()
  relay.start()
  await until(() => stdout.writes === 1)
  stdout.fail = undefined
  const closed = await relay.close()
  process.kill(-child.pid, 'SIGKILL')
  assert.deepEqual(closed, { restored: ALL_STATES, error: undefined })
  assert.equal(stdout.text(), ALL_BACK)
})

test('an output pty with a filter sets everything back after a failed write, once writing works again', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  const { stdout, relay, child } = runOutput("printf '\\033[31ma'; sleep 0.3; printf 'b\\033[0m'; sleep 0.3; printf 'c'", { filter })
  relay.start()
  await until(() => stdout.text().includes('a'))
  stdout.fail = eio()
  await until(() => stdout.writes === 2)
  stdout.fail = undefined
  await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  assert.deepEqual(await relay.close(), { restored: ALL_STATES, error: undefined })
  assert.equal(stdout.text(), `\x1b[31mac${ALL_BACK}`)
})

test('an output pty with a filter ends a link before setting the states back', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  const { stdout, relay, child } = runOutput("printf '\\033]8;;https://example.com/\\033\\\\\\033[31mlink'", { filter })
  relay.start()
  await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  assert.deepEqual(await relay.close(), { restored: ['sgr'], error: undefined })
  assert.equal(stdout.text(), '\x1b]8;;https://example.com/\x1b\\\x1b[31mlink\x1b]8;;\x1b\\\x1b[0m')
})

test('an output pty with a filter tells when setting the states back fails', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  const { stdout, relay, child } = runOutput("printf '\\033[?25l'", { filter })
  relay.start()
  await new Promise((resolve) => child.on('exit', resolve))
  await relay.waitEnd(1000)
  const err = eio()
  stdout.fail = err
  assert.deepEqual(await relay.close(), { restored: ['cursor'], error: err })
})

test('an output pty without a filter adds nothing and does not wait for a write in flight', { skip: process.platform !== 'darwin' }, async () => {
  const { stdout, relay, child } = runOutput("printf '\\033[31mb'; sleep 5", { delay: Infinity })
  relay.start()
  await until(() => stdout.writes === 1)
  assert.deepEqual(await relay.close(), { restored: [] })
  process.kill(-child.pid, 'SIGKILL')
  assert.equal(stdout.text(), '\x1b[31mb')
})

test('checkTerminal is gone only once the other side of the terminal is closed', { skip: process.platform !== 'darwin' }, async () => {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 80, rows: 24 })
  try {
    // The positions of the child: the launcher passes its own 0 to 2 there.
    assert.deepEqual(await checkTerminal({ 0: pty.slave }), { state: 'alive' })
    assert.deepEqual(await checkTerminal({ 1: pty.slave }), { state: 'alive' })
    fs.closeSync(pty.master)
    pty.master = undefined
    assert.deepEqual(await checkTerminal({ 0: pty.slave }), { state: 'gone' })
    assert.deepEqual(await checkTerminal({ 1: pty.slave, 2: pty.slave }), { state: 'gone' })
  } finally {
    for (const fd of [pty.master, pty.slave]) {
      if (fd !== undefined) fs.closeSync(fd)
    }
  }
})

test('checkTerminal is gone once the shell that had the terminal exits and the terminal is revoked', { skip: process.platform !== 'darwin', timeout: 20000 }, async () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'revoke-'))
  try {
    const out = path.join(d, 'out.json')
    const probe = path.join(d, 'probe.mjs')
    // Checks its stdout (the terminal) while the shell runs, then after it exits.
    fs.writeFileSync(
      probe,
      `import fs from 'node:fs'
import { checkTerminal } from ${JSON.stringify(path.join(srcDir, 'lib/pty.mjs'))}
const before = (await checkTerminal({ 1: 1 })).state === 'gone'
let after = false
for (let i = 0; i < 50 && !after; i++) {
  await new Promise((resolve) => setTimeout(resolve, 100))
  after = (await checkTerminal({ 1: 1 })).state === 'gone'
}
fs.writeFileSync(process.argv[2] + '.tmp', JSON.stringify({ before, after }))
fs.renameSync(process.argv[2] + '.tmp', process.argv[2])
`,
    )
    // script gives the shell a terminal of its own; ( … &) leaves the probe
    // there when the shell exits. The input of script is a pipe kept open
    // (sleep): on its end script sends EOF to the terminal, and Bun's 'pipe'
    // is a socket, which script refuses.
    const sh = `set -m; (exec ${JSON.stringify(process.execPath)} ${JSON.stringify(probe)} ${JSON.stringify(out)} &); sleep 1.5`
    const outer = spawn('/bin/sh', ['-c', 'sleep 30 | exec /usr/bin/script -q /dev/null /bin/bash -c "$0"', sh], { stdio: 'ignore', detached: true })
    try {
      await until(() => fs.existsSync(out), 10000)
    } finally {
      try {
        process.kill(-outer.pid, 'SIGKILL')
      } catch {}
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { before: false, after: true })
  } finally {
    fs.rmSync(d, { recursive: true })
  }
})

test('checkTerminal is alive for no descriptor and for one that is no terminal', async () => {
  assert.deepEqual(await checkTerminal({}), { state: 'alive' })
  const d = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'gone-'))
  const fd = fs.openSync(path.join(d, 'f'), 'w')
  try {
    assert.deepEqual(await checkTerminal({ 1: fd }), { state: 'alive' })
  } finally {
    fs.closeSync(fd)
    fs.rmSync(d, { recursive: true })
  }
})

test('checkTerminal tells why it cannot tell', { skip: process.platform !== 'darwin' }, async () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'gone-'))
  const file = path.join(d, 'f')
  fs.writeFileSync(file, '')
  const fd = fs.openSync(file, 'r')
  try {
    // write(2) of 0 bytes to a descriptor not open for writing: EBADF.
    assert.deepEqual(await checkTerminal({ 1: fd }), { state: 'unknown', reason: 'write failed: EBADF' })
    // A gone terminal wins over another error.
    const native = loadNative(nativePath(srcDir))
    const pty = openPty(native, { cols: 80, rows: 24 })
    fs.closeSync(pty.master)
    try {
      assert.deepEqual(await checkTerminal({ 1: fd, 2: pty.slave }), { state: 'gone' })
    } finally {
      fs.closeSync(pty.slave)
    }
    const r = await checkTerminal({ 1: fd }, { perl: path.join(d, 'no-perl') })
    assert.equal(r.state, 'unknown')
    assert.match(r.reason, /^cannot run perl: /)
    // Answers nothing in time.
    const slow = path.join(d, 'slow')
    fs.writeFileSync(slow, '#!/bin/sh\nsleep 10\n')
    fs.chmodSync(slow, 0o755)
    assert.deepEqual(await checkTerminal({ 1: fd }, { perl: slow, timeoutMs: 300 }), { state: 'unknown', reason: 'no answer in 0.3s' })
    const fail = path.join(d, 'fail')
    fs.writeFileSync(fail, '#!/bin/sh\nexit 2\n')
    fs.chmodSync(fail, 0o755)
    assert.deepEqual(await checkTerminal({ 1: fd }, { perl: fail }), { state: 'unknown', reason: 'perl failed' })
    const odd = path.join(d, 'odd')
    fs.writeFileSync(odd, '#!/bin/sh\nexit 255\n')
    fs.chmodSync(odd, 0o755)
    assert.deepEqual(await checkTerminal({ 1: fd }, { perl: odd }), { state: 'unknown', reason: 'perl ended with 255' })
  } finally {
    fs.closeSync(fd)
    fs.rmSync(d, { recursive: true })
  }
})

const eio = () => Object.assign(new Error('write EIO'), { code: 'EIO' })


async function until(cond, ms = 3000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('hold keeps the output from the terminal and the filter; release writes it and goes on', { skip: process.platform !== 'darwin' }, async () => {
  const filter = new TermFilter()
  const { stdout, relay, child } = runOutput("printf a; sleep 0.3; printf '\\033[?7lb'; sleep 0.3; printf c; sleep 0.3", { filter })
  relay.start()
  while (!stdout.text().includes('a')) await sleep(2)
  relay.hold()
  await sleep(500)
  assert.equal(stdout.text(), 'a')
  assert.equal(filter.autoWrapOff, false)
  relay.release()
  const code = await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  assert.equal(code, 0)
  // close() turns auto-wrap back on at the end.
  assert.equal(stdout.text(), 'a\x1b[?7lbc\x1b[?7h')
  assert.equal(filter.autoWrapOff, true)
})

test('output written while held is written after release, and the pty ends after it', { skip: process.platform !== 'darwin' }, async () => {
  // macOS drops what is left unread in a pty once its last slave is closed:
  // the command must still run when the relay is released.
  const filter = new TermFilter()
  const { stdout, relay, child } = runOutput("printf a; sleep 0.2; printf '\\033[?25lb'; sleep 0.5", { filter })
  relay.start()
  while (!stdout.text().includes('a')) await sleep(2)
  relay.hold()
  await relay.waitEnd(400)
  assert.equal(stdout.text(), 'a')
  assert.equal(filter.cursorHidden, false)
  relay.release()
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  // close() shows the cursor at the end.
  assert.equal(stdout.text(), 'a\x1b[?25lb\x1b[?25h')
  assert.equal(filter.cursorHidden, true)
  // After the end, hold and release do nothing.
  relay.hold()
  relay.release()
  await sleep(20)
  assert.equal(stdout.text(), 'a\x1b[?25lb\x1b[?25h')
})

test('writeRaw writes after the output being written, and resolves with the error of a failed write', { skip: process.platform !== 'darwin' }, async () => {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 90, rows: 25, mode: 'w' })
  setOutputOnly(pty.slave)
  const stdout = new FakeOutput({ delay: 100 })
  const relay = new Relay({ native, master: pty.master, output: stdout, size: { columns: 90, rows: 25 } })
  const child = spawn('/bin/bash', ['-c', 'printf x; sleep 0.3; printf y; sleep 2'], { stdio: ['ignore', pty.slave, pty.slave], detached: true })
  fs.closeSync(pty.slave)
  relay.start()
  while (!stdout.text().includes('x')) await sleep(2)
  // The write of x is in flight (its callback comes 100 ms later).
  relay.hold()
  assert.equal(await relay.writeRaw(Buffer.from('R')), undefined)
  await sleep(400)
  assert.equal(stdout.text(), 'xR')
  stdout.fail = eio()
  assert.equal((await relay.writeRaw(Buffer.from('S')))?.code, 'EIO')
  stdout.fail = undefined
  relay.release()
  await until(() => stdout.text() === 'xRy')
  process.kill(-child.pid, 'SIGKILL')
  await exitOf(child)
  await relay.close()
})

test('writeRaw resolves with the error when the write throws', async () => {
  const output = new FakeOutput()
  output.write = () => {
    throw new Error('closed')
  }
  const relay = new Relay({ native: undefined, master: -1, output, size: { columns: 80, rows: 24 } })
  assert.equal((await relay.writeRaw(Buffer.from('R')))?.message, 'closed')
})

test('the relay calls onTerminalLost when its input ends, and for failed writes at most once in recheckMs', { skip: process.platform !== 'darwin' }, async () => {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 90, rows: 25 })
  const stdin = new FakeInput()
  const stdout = new FakeOutput()
  stdout.fail = eio()
  const logs = []
  let lost = 0
  const whys = []
  const relay = new Relay({
    native,
    master: pty.master,
    input: stdin,
    output: stdout,
    onTerminalLost: (why) => {
      lost++
      whys.push(why)
    },
    log: (...a) => logs.push(a.join(' ')),
    recheckMs: 400,
  })
  try {
    relay.start()
    // The first failed write: at once.
    fs.writeSync(pty.slave, 'a\n')
    await until(() => lost === 1)
    const first = Date.now()
    // More failures, by a write and by the 'error' event (node emits both),
    // within recheckMs: one call when recheckMs has passed.
    fs.writeSync(pty.slave, 'b\n')
    await until(() => stdout.writes === 2)
    stdout.emit('error', eio())
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(lost, 1)
    await until(() => lost === 2)
    assert.ok(Date.now() - first >= 350, `rechecked after ${Date.now() - first}ms`)
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(lost, 2)
    // Logged once while the writes fail.
    assert.equal(logs.filter((l) => l.includes('writing to the terminal failed')).length, 1)
    assert.deepEqual(stdout.chunks, [])
    // The input ending is not held back.
    stdin.emit('end')
    assert.equal(lost, 3)
    assert.deepEqual(whys, [WHY_OUTPUT_FAILED, WHY_OUTPUT_FAILED, WHY_INPUT_END])
  } finally {
    fs.closeSync(pty.slave)
    await relay.close()
  }
})

test('after failed writes, the output is written again once writing works', { skip: process.platform !== 'darwin' }, async () => {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 90, rows: 25, mode: 'w' })
  const stdout = new FakeOutput()
  stdout.fail = eio()
  const logs = []
  let lost = 0
  const relay = new Relay({
    native,
    master: pty.master,
    output: stdout,
    onTerminalLost: () => lost++,
    log: (...a) => logs.push(a.join(' ')),
  })
  try {
    relay.start()
    fs.writeSync(pty.slave, 'dropped\n')
    await until(() => lost === 1)
    stdout.fail = undefined
    fs.writeSync(pty.slave, 'shown\n')
    await until(() => stdout.text().includes('shown'))
    assert.doesNotMatch(stdout.text(), /dropped/)
    assert.equal(logs.filter((l) => l.includes('writing to the terminal works again')).length, 1)
    assert.equal(lost, 1)
  } finally {
    fs.closeSync(pty.slave)
    await relay.close()
  }
})

test('the relay goes on reading when a write throws', { skip: process.platform !== 'darwin' }, async () => {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 90, rows: 25, mode: 'w' })
  const stdout = new FakeOutput()
  let throws = true
  const write = stdout.write.bind(stdout)
  stdout.write = (d, cb) => {
    if (throws) throw eio()
    return write(d, cb)
  }
  let lost = 0
  const relay = new Relay({ native, master: pty.master, output: stdout, onTerminalLost: () => lost++ })
  try {
    relay.start()
    fs.writeSync(pty.slave, 'dropped\n')
    await until(() => lost === 1)
    throws = false
    fs.writeSync(pty.slave, 'shown\n')
    await until(() => stdout.text().includes('shown'))
    assert.doesNotMatch(stdout.text(), /dropped/)
  } finally {
    fs.closeSync(pty.slave)
    await relay.close()
  }
})

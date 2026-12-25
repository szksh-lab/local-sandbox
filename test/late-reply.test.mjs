import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CONFIRM_QUERY, DsrQueryCounter, DsrReplyCounter } from '../lib/late-reply.mjs'
import { Relay, loadNative, nativePath, openPty, ptyStdio } from '../lib/pty.mjs'

const srcDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const exitOf = (child) => new Promise((resolve) => child.on('exit', resolve))
const b = (s) => Buffer.from(s, 'latin1')
const queries = (...chunks) => {
  const c = new DsrQueryCounter()
  return chunks.reduce((n, s) => n + c.push(b(s)), 0)
}
const replies = (...chunks) => {
  const c = new DsrReplyCounter()
  return chunks.reduce((n, s) => n + c.push(b(s)), 0)
}

test('DsrQueryCounter counts the CSIs ending with n that have a parameter 5', () => {
  for (const s of ['\x1b[5n', '\x1b[05n', '\x1b[?5n', '\x1b[1;5n', '\x1b[1:5n', '\x1b[5;1n', '\x1b[4294967301n', '\x1b[65536n', 'abc\x1b[5ndef']) {
    assert.equal(queries(s), 1, JSON.stringify(s))
  }
  for (const s of ['\x1b[6n', '\x1b[15n', '\x1b[50n', '\x1b[n', '\x1b[0n', '\x1b[65535n', '\x1b[5m', '\x1b]5n\x07', '5n', '\x1b5n']) {
    assert.equal(queries(s), 0, JSON.stringify(s))
  }
  assert.equal(queries('\x1b[5n\x1b[6n\x1b[5n'), 2)
})

test('DsrQueryCounter counts U+009B as a CSI, but not a lone 9B', () => {
  assert.equal(queries('\xc2\x9b5n'), 1)
  assert.equal(queries('\x9b5n'), 0)
  // A CSI cut by U+009B, which starts another.
  assert.equal(queries('\x1b[6\xc2\x9b5n'), 1)
})

test('DsrQueryCounter skips controls between ESC and [ and inside a CSI', () => {
  for (const s of ['\x1b\r[5n', '\x1b\x07[5n', '\x1b\x7f[5n', '\x1b[5\rn', '\x1b[5\x7fn', '\x1b[\r5n', '\x1b[5\x80n', '\x1b[5\xc2n']) {
    assert.equal(queries(s), 1, JSON.stringify(s))
  }
  // CAN and SUB end the escape before [.
  assert.equal(queries('\x1b\x18[5n'), 0)
  assert.equal(queries('\x1b\x1a[5n'), 0)
})

test('DsrQueryCounter counts a CSI cut after a parameter 5', () => {
  for (const s of ['\x1b[5\x18n', '\x1b[5\x1an', '\x1b[5\x1bn', '\x1b[1;5\x18']) {
    assert.equal(queries(s), 1, JSON.stringify(s))
  }
  assert.equal(queries('\x1b[6\x18n'), 0)
  // The ESC that cut it starts a new one.
  assert.equal(queries('\x1b[5\x1b[5n'), 2)
})

test('DsrQueryCounter counts across chunks', () => {
  assert.equal(queries('\x1b', '[', '5', 'n'), 1)
  assert.equal(queries('\xc2', '\x9b5n'), 1)
  assert.equal(queries('\x1b[42', '949672', '97n'), 1)
})

test('DsrReplyCounter counts ESC [ 0 n and ESC [ 3 n, across chunks', () => {
  assert.equal(replies('\x1b[0n'), 1)
  assert.equal(replies('\x1b[3n'), 1)
  assert.equal(replies('ls\x1b[0n\x1b[0nx'), 2)
  assert.equal(replies('\x1b', '[0', 'n'), 1)
  assert.equal(replies('\x1b\x1b[0n'), 1)
  for (const s of ['\x9b0n', '\xc2\x9b0n', '\x1b[1n', '\x1b[00n', '\x1b[0m', '\x1b[24;1R']) {
    assert.equal(replies(s), 0, JSON.stringify(s))
  }
})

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
  write(d, cb) {
    this.chunks.push(Buffer.from(d))
    if (cb) process.nextTick(() => cb())
    return true
  }
  bytes() {
    return Buffer.concat(this.chunks)
  }
}

function run(script, { lateReplies = true, foreground = true } = {}) {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 90, rows: 25 })
  const stdin = new FakeInput()
  const stdout = new FakeOutput()
  // `checks`: how often the relay asked whether it is in the foreground.
  const term = { foreground, checks: 0 }
  const logs = []
  const log = (...a) => logs.push(a.join(' '))
  const isForeground = () => {
    term.checks++
    return term.foreground
  }
  const relay = new Relay({ native, master: pty.master, input: stdin, output: stdout, isForeground, readSize: () => undefined, lateReplies, log })
  const child = spawn('/bin/bash', ['-c', script], { stdio: ptyStdio(true, pty.slave), detached: true })
  fs.closeSync(pty.slave)
  return { stdin, stdout, term, relay, child, logs }
}

const pty = { skip: !fs.existsSync(nativePath(srcDir)) && 'needs the native module of node-pty (on Linux scripts/build-pty.sh builds it)' }
const answer = (stdin, s) => stdin.emit('data', b(s))
const settled = async (p) => {
  let done = false
  p.then(() => (done = true))
  await sleep(30)
  return done
}

test('after the command ends, confirm drops the input until the answers catch up with the queries', pty, async () => {
  const { stdin, stdout, relay, child } = run("printf 'x\\033[5ny'")
  relay.start()
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  // Raw until the check: keys are not echoed.
  assert.deepEqual(stdin.raw, [false, true])
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  assert.ok(stdout.bytes().subarray(-CONFIRM_QUERY.length).equals(CONFIRM_QUERY))
  // The answer to the command's query: not the end yet.
  answer(stdin, '\x1b[0n\x1b[21tTITLE')
  assert.equal(await settled(p), false)
  answer(stdin, 'ls\r\x1b[0nmore')
  const r = await p
  assert.equal(r.result, 'answered')
  assert.equal(r.queries, 2)
  assert.equal(r.replies, 2)
  assert.ok(r.discarded > 0)
  relay.stopInput('exit')
  assert.deepEqual(stdin.raw, [false, true, false])
})

test('confirm gives up after the time limit, and the counts start over', pty, async () => {
  const { stdin, relay, child } = run("printf '\\033[5n'")
  relay.start()
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  const r = await relay.confirm({ timeoutMs: 100 })
  assert.equal(r.result, 'timeout')
  assert.equal(r.timedOut, true)
  assert.equal(r.replies, r.queries)
  // The next check waits for its own answer only.
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  relay.stopInput('exit')
})

test('confirm ends at once when the terminal input ends', pty, async () => {
  const { stdin, relay, child } = run('true')
  relay.start()
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  const t = Date.now()
  const p = relay.confirm({ timeoutMs: 5000 })
  await sleep(10)
  stdin.emit('end')
  const r = await p
  assert.equal(r.result, 'the input stopped')
  assert.ok(Date.now() - t < 1000)
})

test('answers read before the queries are not counted', pty, async () => {
  const { stdin, relay, child } = run("sleep 0.3; printf '\\033[5n'")
  relay.start()
  // An old answer in the terminal's input (to something written before).
  answer(stdin, '\x1b[0n')
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal(await settled(p), false)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  relay.stopInput('exit')
})

test('the queries the launcher notes are waited for', pty, async () => {
  const { stdin, relay, child } = run('true')
  relay.start()
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  relay.noteOutput('sandbox: warning: \x1b[5n\n')
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal(await settled(p), false)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  relay.stopInput('exit')
})

test('confirm reads the input again when it ended suspended in the foreground', pty, async () => {
  const { stdin, relay, child } = run("sleep 0.2; printf '\\033[5n'")
  relay.start()
  relay.suspend()
  assert.equal(stdin.paused, true)
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  // Suspended: not read at the end of the pty.
  assert.equal(stdin.paused, true)
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  assert.equal(stdin.paused, false)
  assert.equal(stdin.raw.at(-1), true)
  answer(stdin, '\x1b[0n\x1b[0n')
  assert.equal((await p).result, 'answered')
  relay.stopInput('exit')
  assert.equal(stdin.raw.at(-1), false)
})

test('a suspended input is not read in the background', pty, async () => {
  const { stdin, term, relay, child } = run('true')
  relay.start()
  term.foreground = false
  relay.suspend()
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  assert.equal(stdin.paused, true)
  const r = await relay.confirm()
  assert.equal(r.skipped, 'not in the foreground')
  assert.equal(stdin.paused, true)
})

test('without lateReplies nothing is written and the input stops at the end of the pty', pty, async () => {
  const { stdin, stdout, relay, child } = run("printf '\\033[5n'", { lateReplies: false })
  relay.start()
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  assert.deepEqual(stdin.raw, [false, true, false])
  const before = stdout.bytes().length
  const r = await relay.confirm()
  assert.equal(r.skipped, 'stdin and stdout are not the same terminal')
  assert.equal(stdout.bytes().length, before)
})

test('discard reads the input even when it was paused for a full queue', pty, async () => {
  const { stdin, relay, child } = run('sleep 5')
  relay.start()
  await sleep(50)
  // The command reads nothing: the queue fills and the input is paused.
  stdin.emit('data', Buffer.alloc(2 * 1024 * 1024, 'a'))
  await sleep(50)
  assert.equal(stdin.paused, true)
  assert.equal(relay.discard(), true)
  assert.equal(stdin.paused, false)
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.close()
  relay.stopInput('exit')
})

test('holdOutput keeps the output of the pty from the terminal until releaseOutput', pty, async () => {
  const { stdout, relay, child } = run('while :; do printf x; /bin/sleep 0.01; done')
  relay.start()
  await sleep(100)
  assert.equal(relay.discard(), true)
  relay.holdOutput()
  // A read in flight may still come in: it is kept, not written.
  await sleep(50)
  const held = stdout.bytes().length
  await sleep(150)
  assert.equal(stdout.bytes().length, held)
  // Released (and back to relaying the input, as after fg).
  assert.equal(relay.resume(), true)
  relay.releaseOutput()
  await sleep(150)
  assert.ok(stdout.bytes().length > held)
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.close()
})

test('a key relayed after the command ended does not stop the check', pty, async () => {
  const { stdin, stdout, relay, child } = run("printf '\\033[5n'")
  const exited = exitOf(child)
  relay.start()
  // The terminal answers once the query has reached it.
  while (!stdout.bytes().includes(b('\x1b[5n'))) await sleep(1)
  await exited
  // Before the relay sees the end of the pty: writing it may fail (EIO).
  answer(stdin, '\x1b[0n')
  await relay.waitEnd(1000)
  await relay.close()
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  const r = await p
  assert.equal(r.result, 'answered')
  relay.stopInput('exit')
})

test('a relay closed before it started does not read the input', pty, async () => {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 90, rows: 25 })
  const stdin = new FakeInput()
  const relay = new Relay({ native, master: pty.master, input: stdin, output: new FakeOutput(), isForeground: () => true, readSize: () => undefined, lateReplies: true })
  fs.closeSync(pty.slave)
  await relay.close()
  assert.equal(relay.discarding, false)
  assert.equal(stdin.paused, true)
  assert.deepEqual(stdin.raw, [])
  assert.equal((await relay.confirm()).skipped, 'not started')
})

test('the CAN of the query ends a sequence left open in the count too', pty, async () => {
  const { stdin, relay, child } = run('true')
  relay.start()
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  // Left open: the terminal drops it at the CAN of the query.
  relay.noteOutput('\x1b[')
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  // Not the end of a query: the CAN ended it.
  relay.noteOutput('5n')
  const q = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  const r = await q
  assert.equal(r.result, 'answered')
  assert.equal(r.queries, r.replies)
  relay.stopInput('exit')
})

// The check of a stop aborted (the command continued): pty-job's
// reconcile() aborts it and resumes the input at once, in the same tick.
// The command echoes what it reads (`cat` on a raw pty without echo).
const ECHO = 'stty raw -echo; exec cat'
const echoReady = async (stdin, stdout) => {
  // Relayed and echoed once the command reads the pty raw.
  for (let i = 0; !stdout.bytes().includes(b('ready')); i++) {
    if (i % 20 === 0) answer(stdin, 'ready')
    await sleep(5)
  }
}
async function abortedCheck(stdin, stdout, relay, { timeoutMs = 2000 } = {}) {
  await echoReady(stdin, stdout)
  assert.equal(relay.discard(), true)
  const ac = new AbortController()
  const p = relay.confirm({ timeoutMs, signal: ac.signal })
  while (!stdout.bytes().includes(CONFIRM_QUERY)) await sleep(1)
  ac.abort()
  return { p, resumed: relay.resume() }
}
const waitLog = (logs, re) => logs.filter((l) => re.test(l))
const WAIT_START = /the check was aborted: drop the input/
const WAIT_END = /stop dropping the input after the aborted check/
const end = async (child, relay) => {
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.close()
  relay.stopInput('exit')
}

test('after an aborted check, the input is dropped until the terminal answers its query', pty, async () => {
  const { stdin, stdout, relay, child, logs } = run(ECHO)
  relay.start()
  const { p, resumed } = await abortedCheck(stdin, stdout, relay)
  assert.equal(resumed, true)
  assert.equal((await p).result, 'aborted')
  answer(stdin, 'AAA')
  await sleep(50)
  // The answer, and what came with it in the same read, are dropped.
  answer(stdin, '\x1b[0nBBB')
  answer(stdin, 'CCC')
  while (!stdout.bytes().includes(b('CCC'))) await sleep(5)
  const out = stdout.bytes()
  assert.equal(out.includes(b('AAA')), false)
  assert.equal(out.includes(b('BBB')), false)
  assert.equal(out.includes(b('\x1b[0n')), false)
  assert.equal(relay.discarding, false)
  assert.equal(waitLog(logs, WAIT_START).length, 1)
  const ends = waitLog(logs, WAIT_END)
  assert.equal(ends.length, 1)
  assert.match(ends[0], /answered \(\d+ ms, 10 bytes dropped\)/)
  await end(child, relay)
})

test('a second resume() while waiting after an aborted check changes nothing', pty, async () => {
  const { stdin, stdout, relay, child, logs } = run(ECHO)
  relay.start()
  const { p } = await abortedCheck(stdin, stdout, relay, { timeoutMs: 200 })
  await p
  assert.equal(relay.resume(), true)
  answer(stdin, 'AAA')
  await sleep(50)
  assert.equal(stdout.bytes().includes(b('AAA')), false)
  // No answer: relayed again at the deadline, once.
  await sleep(300)
  answer(stdin, 'CCC')
  while (!stdout.bytes().includes(b('CCC'))) await sleep(5)
  assert.equal(waitLog(logs, WAIT_START).length, 1)
  const ends = waitLog(logs, WAIT_END)
  assert.equal(ends.length, 1)
  assert.match(ends[0], /timeout/)
  await end(child, relay)
})

test('a check aborted before its query relays the input again at once', pty, async () => {
  const { stdin, stdout, relay, child, logs } = run(ECHO)
  relay.start()
  await echoReady(stdin, stdout)
  assert.equal(relay.discard(), true)
  const ac = new AbortController()
  ac.abort()
  assert.equal((await relay.confirm({ signal: ac.signal })).skipped, 'aborted')
  assert.equal(relay.resume(), true)
  assert.equal(relay.discarding, false)
  answer(stdin, 'CCC')
  while (!stdout.bytes().includes(b('CCC'))) await sleep(5)
  assert.equal(waitLog(logs, WAIT_START).length, 0)
  await end(child, relay)
})

test('at the deadline after an aborted check, only the answers up to its query are given up', pty, async () => {
  // The command writes a query while the input is dropped.
  const { stdin, stdout, relay, child } = run("stty raw -echo; sleep 0.4; printf '\\033[5n'; exec cat")
  relay.start()
  await sleep(100)
  assert.equal(relay.discard(), true)
  const ac = new AbortController()
  const p = relay.confirm({ timeoutMs: 700, signal: ac.signal })
  while (!stdout.bytes().includes(CONFIRM_QUERY)) await sleep(1)
  ac.abort()
  assert.equal(relay.resume(), true)
  await p
  // The command's query reaches the terminal (after the check's).
  const at = stdout.bytes().indexOf(CONFIRM_QUERY) + CONFIRM_QUERY.length
  while (!stdout.bytes().subarray(at).includes(b('\x1b[5n'))) await sleep(5)
  // Past the deadline (700 ms after the check's query).
  await sleep(600)
  assert.equal(relay.discarding, false)
  // The answer to the command's query is still waited for, then this check's.
  assert.equal(relay.discard(), true)
  const q = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal(await settled(q), false)
  answer(stdin, '\x1b[0n')
  assert.equal((await q).result, 'answered')
  await end(child, relay)
})

test('resume() after the deadline of an aborted check relays at once and gives its answer up', pty, async () => {
  const { stdin, stdout, relay, child, logs } = run(ECHO)
  relay.start()
  const ready = await abortedCheck(stdin, stdout, relay, { timeoutMs: 100 })
  await ready.p
  // Stopped again (the wait ends), and continued after the deadline.
  assert.equal(relay.discard(), true)
  await sleep(200)
  assert.equal(relay.resume(), true)
  assert.equal(relay.discarding, false)
  answer(stdin, 'CCC')
  while (!stdout.bytes().includes(b('CCC'))) await sleep(5)
  // Not waited for by the next check.
  assert.equal(relay.discard(), true)
  const q = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal((await q).result, 'answered')
  assert.equal(waitLog(logs, WAIT_END).length, 1)
  assert.match(waitLog(logs, WAIT_END)[0], /dropping the input again/)
  await end(child, relay)
})

test('a check while waiting after an aborted one waits for both answers', pty, async () => {
  const { stdin, stdout, relay, child } = run(ECHO)
  relay.start()
  const { p } = await abortedCheck(stdin, stdout, relay, { timeoutMs: 200 })
  await p
  // Stopped again.
  assert.equal(relay.discard(), true)
  const q = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal(await settled(q), false)
  // The deadline of the aborted check passes: still dropped.
  await sleep(250)
  assert.equal(relay.discarding, true)
  answer(stdin, 'AAA\x1b[0n')
  assert.equal((await q).result, 'answered')
  await sleep(50)
  assert.equal(stdout.bytes().includes(b('AAA')), false)
  await end(child, relay)
})

test('suspend() while waiting after an aborted check is not undone at the deadline', pty, async () => {
  const { stdin, stdout, relay, child, logs } = run(ECHO)
  relay.start()
  const { p } = await abortedCheck(stdin, stdout, relay, { timeoutMs: 200 })
  await p
  relay.suspend()
  assert.equal(stdin.raw.at(-1), false)
  await sleep(300)
  assert.equal(stdin.raw.at(-1), false)
  assert.equal(relay.discarding, false)
  assert.equal(stdin.paused, true)
  assert.match(waitLog(logs, WAIT_END)[0], /suspended/)
  await end(child, relay)
})

test('the end of the input while waiting after an aborted check is not undone at the deadline', pty, async () => {
  const { stdin, stdout, relay, child, logs } = run(ECHO)
  relay.start()
  const { p } = await abortedCheck(stdin, stdout, relay, { timeoutMs: 200 })
  await p
  stdin.emit('end')
  assert.equal(stdin.raw.at(-1), false)
  await sleep(300)
  assert.equal(stdin.raw.at(-1), false)
  assert.equal(relay.discarding, false)
  assert.match(waitLog(logs, WAIT_END)[0], /the input stopped/)
  await end(child, relay)
})

test('when the command ends while waiting after an aborted check, the check at the end waits for its answer', pty, async () => {
  const { stdin, stdout, relay, child, logs } = run(ECHO)
  relay.start()
  const { p } = await abortedCheck(stdin, stdout, relay, { timeoutMs: 300 })
  await p
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  // Past the deadline: still dropped, for the check at the end.
  await sleep(350)
  assert.equal(relay.discarding, true)
  assert.equal(waitLog(logs, WAIT_END).length, 1)
  assert.match(waitLog(logs, WAIT_END)[0], /the pty ended/)
  const q = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  // The answer to the aborted check, then this one's.
  answer(stdin, '\x1b[0n')
  assert.equal(await settled(q), false)
  answer(stdin, '\x1b[0n')
  assert.equal((await q).result, 'answered')
  relay.stopInput('exit')
})

// The launcher went to the background after the check of a stop aborted
// (stopped from outside, then bg): the outer shell reads the answer to its
// query. pty-job's reconcile() aborts the check, then suspends the input.
const GIVE_UP = /the input goes to the outer shell: give up the answers not read yet/
const backAndStopAgain = async (stdin, stdout, relay, term) => {
  term.foreground = true
  assert.equal(relay.resume(), true)
  answer(stdin, 'CCC')
  while (!stdout.bytes().includes(b('CCC'))) await sleep(5)
  assert.equal(relay.discard(), true)
  // Not the promise itself: the caller answers before it settles.
  return { q: relay.confirm({ timeoutMs: 2000 }) }
}

test('after an aborted check and suspend(), the next check does not wait for its answer', pty, async () => {
  const { stdin, stdout, relay, child, term, logs } = run(ECHO)
  relay.start()
  const { p } = await abortedCheck(stdin, stdout, relay)
  await p
  term.foreground = false
  relay.suspend()
  const { q } = await backAndStopAgain(stdin, stdout, relay, term)
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal((await q).result, 'answered')
  assert.equal(waitLog(logs, GIVE_UP).length, 1)
  assert.match(waitLog(logs, GIVE_UP)[0], /\(1\)$/)
  await end(child, relay)
})

test('suspend() right after an aborted check, without resume(), gives its answer up', pty, async () => {
  const { stdin, stdout, relay, child, term, logs } = run(ECHO)
  relay.start()
  await echoReady(stdin, stdout)
  assert.equal(relay.discard(), true)
  const ac = new AbortController()
  const p = relay.confirm({ timeoutMs: 2000, signal: ac.signal })
  while (!stdout.bytes().includes(CONFIRM_QUERY)) await sleep(1)
  ac.abort()
  term.foreground = false
  relay.suspend()
  assert.equal((await p).result, 'aborted')
  const { q } = await backAndStopAgain(stdin, stdout, relay, term)
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal((await q).result, 'answered')
  assert.equal(waitLog(logs, GIVE_UP).length, 1)
  await end(child, relay)
})

test('after an aborted check and suspend(), a stop continued before its check relays at once', pty, async () => {
  const { stdin, stdout, relay, child, term, logs } = run(ECHO)
  relay.start()
  const { p } = await abortedCheck(stdin, stdout, relay)
  await p
  term.foreground = false
  relay.suspend()
  term.foreground = true
  assert.equal(relay.resume(), true)
  // Stopped again, and continued while draining (before the deadline).
  assert.equal(relay.discard(), true)
  assert.equal(relay.resume(), true)
  assert.equal(relay.discarding, false)
  answer(stdin, 'CCC')
  while (!stdout.bytes().includes(b('CCC'))) await sleep(5)
  assert.equal(waitLog(logs, WAIT_START).length, 1)
  await end(child, relay)
})

test('suspend() after an aborted check gives up the answers to the queries of the command too', pty, async () => {
  // The command writes a query after the check's.
  const { stdin, stdout, relay, child, term } = run("stty raw -echo; sleep 0.4; printf '\\033[5n'; exec cat")
  relay.start()
  await sleep(100)
  assert.equal(relay.discard(), true)
  const ac = new AbortController()
  const p = relay.confirm({ timeoutMs: 2000, signal: ac.signal })
  while (!stdout.bytes().includes(CONFIRM_QUERY)) await sleep(1)
  ac.abort()
  assert.equal(relay.resume(), true)
  await p
  const at = stdout.bytes().indexOf(CONFIRM_QUERY) + CONFIRM_QUERY.length
  while (!stdout.bytes().subarray(at).includes(b('\x1b[5n'))) await sleep(5)
  term.foreground = false
  relay.suspend()
  term.foreground = true
  assert.equal(relay.resume(), true)
  assert.equal(relay.discard(), true)
  const q = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  // The outer shell read the answer to the command's query: this check's only.
  answer(stdin, '\x1b[0n')
  assert.equal((await q).result, 'answered')
  await end(child, relay)
})

test('suspend() after the answer to an aborted check came gives nothing up', pty, async () => {
  const { stdin, stdout, relay, child, term, logs } = run(ECHO)
  relay.start()
  await echoReady(stdin, stdout)
  assert.equal(relay.discard(), true)
  const ac = new AbortController()
  const p = relay.confirm({ timeoutMs: 2000, signal: ac.signal })
  while (!stdout.bytes().includes(CONFIRM_QUERY)) await sleep(1)
  ac.abort()
  await p
  // The answer comes before resume(): the wait is still set, with nothing to wait for.
  answer(stdin, '\x1b[0n')
  term.foreground = false
  relay.suspend()
  assert.equal(waitLog(logs, GIVE_UP).length, 0)
  const { q } = await backAndStopAgain(stdin, stdout, relay, term)
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal((await q).result, 'answered')
  await end(child, relay)
})

test('suspend() after the deadline of an aborted check, without resume(), gives its answer up', pty, async () => {
  const { stdin, stdout, relay, child, term, logs } = run(ECHO)
  relay.start()
  await echoReady(stdin, stdout)
  assert.equal(relay.discard(), true)
  const ac = new AbortController()
  const p = relay.confirm({ timeoutMs: 100, signal: ac.signal })
  while (!stdout.bytes().includes(CONFIRM_QUERY)) await sleep(1)
  ac.abort()
  await p
  // Past the deadline before the launcher went to the background.
  await sleep(200)
  term.foreground = false
  relay.suspend()
  const { q } = await backAndStopAgain(stdin, stdout, relay, term)
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal((await q).result, 'answered')
  assert.equal(waitLog(logs, GIVE_UP).length, 1)
  await end(child, relay)
})

// The launcher in the background (bg): the outer shell reads the answers to
// what is written meanwhile.
const UNCOUNTED = /back in the foreground: the queries written in the background were not counted/
const QUERY = '\x1b[5n'
const stopCheck = async (stdin, relay) => {
  // Ctrl-Z: the check, answered, then the input goes to the outer shell.
  assert.equal(relay.discard(), true)
  relay.holdOutput()
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  relay.suspend()
}
const toBackground = (relay, term) => {
  // bg: reconcile() in the background.
  term.foreground = false
  relay.suspend({ background: true })
  relay.releaseOutput()
}
const shown = async (stdout, s, from = 0) => {
  while (!stdout.bytes().subarray(from).includes(b(s))) await sleep(5)
}
// fg, and Ctrl-Z again: the terminal answers the new query at once.
const nextCheck = async (stdin, relay, term) => {
  term.foreground = true
  assert.equal(relay.resume(), true)
  assert.equal(relay.discard(), true)
  // Not the promise itself: the caller answers before it settles.
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  return { p }
}

test('a query the command writes in the background is not waited for by the next check', pty, async () => {
  const { stdin, stdout, term, relay, child, logs } = run("sleep 0.3; printf 'Q\\033[5n'; exec sleep 5")
  relay.start()
  await sleep(50)
  await stopCheck(stdin, relay)
  toBackground(relay, term)
  await shown(stdout, 'Q' + QUERY)
  const { p } = await nextCheck(stdin, relay, term)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  assert.equal(waitLog(logs, UNCOUNTED).length, 1)
  assert.match(waitLog(logs, UNCOUNTED)[0], /\(1\)$/)
  assert.equal(waitLog(logs, GIVE_UP).length, 0)
  await end(child, relay)
})

test('a query in the output held for the check, written after bg, is not counted', pty, async () => {
  const { stdin, stdout, term, relay, child, logs } = run("sleep 0.2; printf 'H\\033[5n'; exec sleep 5")
  relay.start()
  await sleep(50)
  await stopCheck(stdin, relay)
  // Written by the command while the launcher is stopped: held.
  await sleep(300)
  assert.equal(stdout.bytes().includes(b('H')), false)
  toBackground(relay, term)
  await shown(stdout, 'H' + QUERY)
  const { p } = await nextCheck(stdin, relay, term)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  assert.equal(waitLog(logs, UNCOUNTED).length, 1)
  assert.match(waitLog(logs, UNCOUNTED)[0], /\(1\)$/)
  assert.equal(waitLog(logs, GIVE_UP).length, 0)
  await end(child, relay)
})

test('suspend() gives up the answer to a query written before it', pty, async () => {
  const { stdin, stdout, term, relay, child, logs } = run("sleep 0.1; printf '\\033[5n'; exec sleep 5")
  relay.start()
  await shown(stdout, QUERY)
  // The terminal has not answered yet: the outer shell reads the answer.
  term.foreground = false
  relay.suspend({ background: true })
  assert.equal(waitLog(logs, GIVE_UP).length, 1)
  assert.match(waitLog(logs, GIVE_UP)[0], /\(1\)$/)
  const { p } = await nextCheck(stdin, relay, term)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  await end(child, relay)
})

test('a query written after fg is waited for by the next check', pty, async () => {
  const { stdin, stdout, term, relay, child } = run("sleep 0.3; printf '\\033[5n'; exec sleep 5")
  relay.start()
  await sleep(50)
  term.foreground = false
  relay.suspend({ background: true })
  await sleep(50)
  term.foreground = true
  assert.equal(relay.resume(), true)
  await shown(stdout, QUERY)
  assert.equal(relay.discard(), true)
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal(await settled(p), false)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  await end(child, relay)
})

test('a query the launcher notes in the background is not waited for', pty, async () => {
  const { stdin, term, relay, child, logs } = run('exec sleep 5')
  relay.start()
  await sleep(50)
  term.foreground = false
  relay.suspend({ background: true })
  relay.noteOutput(`sandbox: warning: ${QUERY}\n`)
  const { p } = await nextCheck(stdin, relay, term)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  assert.equal(waitLog(logs, UNCOUNTED).length, 1)
  await end(child, relay)
})

test('in the background, whether the launcher is back in front is asked at most once in 100 ms', pty, async () => {
  const { stdin, term, relay, child, logs } = run('exec sleep 5')
  relay.start()
  await sleep(50)
  term.foreground = false
  relay.suspend({ background: true })
  await sleep(150)
  const checks = term.checks
  relay.noteOutput(QUERY)
  relay.noteOutput(QUERY)
  assert.equal(term.checks, checks + 1)
  // Back in front without reading the input: asked again, and counted.
  await sleep(150)
  term.foreground = true
  relay.noteOutput(QUERY)
  assert.equal(term.checks, checks + 2)
  assert.match(waitLog(logs, UNCOUNTED)[0], /\(2\)$/)
  assert.equal(relay.discard(), true)
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal(await settled(p), false)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  await end(child, relay)
})

test('after the command ended in the background, a query written back in front is waited for at the end', pty, async () => {
  const { stdin, term, relay, child } = run('true')
  relay.start()
  term.foreground = false
  relay.suspend({ background: true })
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  // fg: the closed relay does not read the input again until the check.
  await sleep(150)
  term.foreground = true
  relay.noteOutput(`sandbox: warning: ${QUERY}\n`)
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal(await settled(p), false)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  relay.stopInput('exit')
})

test('suspend() back in front before the input is read gives up a query counted meanwhile', pty, async () => {
  const { stdin, stdout, term, relay, child, logs } = run("sleep 0.3; printf '\\033[5n'; exec sleep 5")
  relay.start()
  await sleep(50)
  term.foreground = false
  relay.suspend({ background: true })
  // fg without SIGCONT: the input is not read yet, the query is counted.
  await sleep(150)
  term.foreground = true
  await shown(stdout, QUERY)
  // kill -TSTP of the launcher: the outer shell reads the answer.
  relay.suspend()
  assert.equal(waitLog(logs, GIVE_UP).length, 1)
  assert.match(waitLog(logs, GIVE_UP)[0], /\(1\)$/)
  const { p } = await nextCheck(stdin, relay, term)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  await end(child, relay)
})

test('the command ended while the launcher was stopped, then bg: the held output is not waited for at the end', pty, async () => {
  // The command ends once its output is shown (the end of the pty comes
  // after what is held: here the pty must stay open meanwhile, which
  // pty-session does for the launcher).
  const { stdin, stdout, term, relay, child, logs } = run("sleep 0.2; printf 'H\\033[5n'; exec sleep 5")
  relay.start()
  await sleep(50)
  await stopCheck(stdin, relay)
  await sleep(300)
  assert.equal(stdout.bytes().includes(b('H')), false)
  // The end of the command (PtyJob#end) before the reconcile() of SIGCONT:
  // the held output is written, its query counted, then given up.
  term.foreground = false
  relay.releaseOutput()
  await shown(stdout, 'H' + QUERY)
  relay.noteBackground()
  assert.equal(waitLog(logs, GIVE_UP).length, 1)
  relay.noteOutput(`sandbox: warning: ${QUERY}\n`)
  child.kill('SIGKILL')
  await exitOf(child)
  await relay.waitEnd(1000)
  await relay.close()
  // fg during the cleanup: the check at the end waits for its own answer only.
  await sleep(150)
  term.foreground = true
  const p = relay.confirm({ timeoutMs: 2000 })
  await sleep(10)
  answer(stdin, '\x1b[0n')
  assert.equal((await p).result, 'answered')
  assert.match(waitLog(logs, UNCOUNTED)[0], /\(1\)$/)
  relay.stopInput('exit')
})

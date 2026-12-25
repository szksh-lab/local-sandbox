import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { deferSignals, holdSignals } from '../lib/signals.mjs'
import { makeTmpdir } from './tmpdir.mjs'

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']
const moduleUrl = pathToFileURL(path.join(import.meta.dirname, '../lib/signals.mjs')).href

// How the synchronous section is entered: the launcher takes the lock after an
// awaited child process (git), in a poll callback.
const BEFORE = {
  'top-level': '',
  'fs I/O': "await fs.promises.stat(process.execPath)",
  'child process': "await new Promise((r) => execFile(process.execPath, ['-e', ''], r))",
  setImmediate: 'await new Promise((r) => setImmediate(r))',
  'setTimeout(0)': 'await new Promise((r) => setTimeout(r, 0))',
}

// A child that holds a "lock" (a file) over synchronous code, removes it, and
// stops by a signal received meanwhile. self: the child sends sig to itself in
// the section; otherwise it prints ready there and stays in the section until
// the parent has sent it and created the file sent.
function childScript(before, self, sig) {
  return `
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { deferSignals, exitBySignal } from ${JSON.stringify(moduleUrl)}
const [lock, sent] = process.argv.slice(1)
${before}
fs.writeFileSync(lock, '')
const release = deferSignals(${JSON.stringify(SIGNALS)})
${self ? `process.kill(process.pid, ${JSON.stringify(sig)})` : "fs.writeSync(1, 'ready\\n')"}
const end = Date.now() + ${self ? 50 : 10_000}
while (Date.now() < end && ${self ? 'true' : '!fs.existsSync(sent)'}) {}
fs.rmSync(lock)
const got = await release()
if (got) exitBySignal(got)
fs.writeSync(1, 'went on\\n')
`
}

function runChild(script, lock, onReady) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, lock, `${lock}.sent`], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
      if (onReady && out.includes('ready\n')) {
        onReady(child)
        onReady = undefined
      }
    })
    child.on('error', reject)
    // close, not exit: exit may come before stdout is read to the end.
    child.on('close', (code, signal) => resolve({ code, signal, out }))
  })
}

const tmpdir = () => makeTmpdir('signals-test-')

for (const [name, before] of Object.entries(BEFORE)) {
  test(`a signal sent to itself in the section stops it after the section (${name})`, async () => {
    const lock = path.join(tmpdir(), 'lock')
    const r = await runChild(childScript(before, true, 'SIGTERM'), lock)
    assert.equal(r.signal, 'SIGTERM')
    assert.equal(r.out, '')
    assert.equal(fs.existsSync(lock), false)
  })
}

for (const sig of SIGNALS) {
  for (const name of ['top-level', 'child process']) {
    test(`${sig} from outside in the section stops it after the section (${name})`, async () => {
      const lock = path.join(tmpdir(), 'lock')
      const r = await runChild(childScript(BEFORE[name], false, sig), lock, (child) => {
        child.kill(sig)
        fs.writeFileSync(`${lock}.sent`, '')
      })
      assert.equal(r.signal, sig)
      assert.equal(r.out, 'ready\n')
      assert.equal(fs.existsSync(lock), false)
    })
  }
}

test('release() without a signal resolves to undefined and removes the handlers', async () => {
  const before = SIGNALS.map((s) => process.listenerCount(s))
  const release = deferSignals(SIGNALS)
  assert.deepEqual(
    SIGNALS.map((s) => process.listenerCount(s)),
    before.map((n) => n + 1),
  )
  assert.equal(await release(), undefined)
  assert.deepEqual(
    SIGNALS.map((s) => process.listenerCount(s)),
    before,
  )
})

// holdSignals: SIGINT and SIGTERM from the end of srt's start to the
// launcher's handlers.
const HELD = ['SIGINT', 'SIGTERM']

// A child that holds HELD, replacing srt's listeners (process.once, added
// after the list of those to keep), and gets sig in synchronous code: sent to
// itself, or from outside after it prints ready. Then:
// - settle: it settles and prints what it received
// - hand over: it adds the next handler, releases, and prints what reached it
function holdScript(before, self, sig, then) {
  return `
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { holdSignals } from ${JSON.stringify(moduleUrl)}
const [, sent] = process.argv.slice(1)
const signals = ${JSON.stringify(HELD)}
${before}
const keep = new Map(signals.map((s) => [s, process.listeners(s)]))
let srt = 0
for (const s of signals) process.once(s, () => srt++)
const hold = holdSignals(signals, { replacing: keep })
const counts = signals.map((s) => process.listenerCount(s)).join(',')
${self ? `process.kill(process.pid, ${JSON.stringify(sig)})` : "fs.writeSync(1, 'ready\\n')"}
const end = Date.now() + ${self ? 50 : 10_000}
while (Date.now() < end && ${self ? 'true' : '!fs.existsSync(sent)'}) {}
${
  then === 'settle'
    ? `await hold.settle()
const got = hold.received()
hold.release()`
    : `const got = []
for (const s of signals) process.on(s, (x) => got.push(x))
hold.release()
await new Promise((r) => setTimeout(r, 100))`
}
fs.writeSync(1, JSON.stringify({ counts, srt, got, after: signals.map((s) => process.listenerCount(s)) }) + '\\n')
`
}

function lastLine(out) {
  return JSON.parse(out.trim().split('\n').at(-1))
}

for (const [name, before] of Object.entries(BEFORE)) {
  test(`holdSignals: a signal sent to itself in synchronous code is received after settle() (${name})`, async () => {
    const r = await runChild(holdScript(before, true, 'SIGTERM', 'settle'), path.join(tmpdir(), 'x'))
    assert.equal(r.code, 0)
    assert.deepEqual(lastLine(r.out), { counts: '1,1', srt: 0, got: 'SIGTERM', after: [0, 0] })
  })
}

for (const sig of HELD) {
  for (const name of ['top-level', 'child process']) {
    test(`holdSignals: ${sig} from outside in synchronous code is received after settle() (${name})`, async () => {
      const x = path.join(tmpdir(), 'x')
      const r = await runChild(holdScript(BEFORE[name], false, sig, 'settle'), x, (child) => {
        child.kill(sig)
        fs.writeFileSync(`${x}.sent`, '')
      })
      assert.equal(r.code, 0)
      assert.deepEqual(lastLine(r.out), { counts: '1,1', srt: 0, got: sig, after: [0, 0] })
    })

    test(`holdSignals: ${sig} from outside in synchronous code reaches the next handler once, after release() (${name})`, async () => {
      const x = path.join(tmpdir(), 'x')
      const r = await runChild(holdScript(BEFORE[name], false, sig, 'hand over'), x, (child) => {
        child.kill(sig)
        fs.writeFileSync(`${x}.sent`, '')
      })
      assert.equal(r.code, 0)
      assert.deepEqual(lastLine(r.out), { counts: '1,1', srt: 0, got: [sig], after: [1, 1] })
    })
  }
}

test('holdSignals: release() removes only its handlers, and received() is undefined without a signal', () => {
  const before = HELD.map((s) => process.listenerCount(s))
  const hold = holdSignals(HELD)
  assert.deepEqual(
    HELD.map((s) => process.listenerCount(s)),
    before.map((n) => n + 1),
  )
  assert.equal(hold.received(), undefined)
  hold.release()
  hold.release()
  assert.deepEqual(
    HELD.map((s) => process.listenerCount(s)),
    before,
  )
})

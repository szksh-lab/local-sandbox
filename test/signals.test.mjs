import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { deferSignals } from '../lib/signals.mjs'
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

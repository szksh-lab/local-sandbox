// What the launcher's lock writes to stderr and the log, and its owner
// record, with a real lock directory. withLock, withLockRetryOnChange and
// describeLock themselves are tested in lock.test.mjs and lock-owner.test.mjs.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { withClaudeDirLock } from '../lib/claude-dir-lock.mjs'
import { LockTimeoutError } from '../lib/lock.mjs'
import { OWNER_FILE, lockTimeoutMessage, parseOwner } from '../lib/lock-owner.mjs'
import { makeTmpdir } from './tmpdir.mjs'

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']
// Within the range parseOwner accepts, and no process has it.
const NO_SUCH_PID = 2147483647
const moduleUrl = pathToFileURL(path.join(import.meta.dirname, '../lib/claude-dir-lock.mjs')).href

// The lock in a new directory, and the options recording what is written to
// the log and stderr. describeError is replaced, to see that the log gets
// what it returns.
function setup() {
  const lock = path.join(makeTmpdir('claude-dir-lock-test-'), 'claude-dir.lock')
  const logged = []
  const stderr = []
  const opts = {
    ownStart: 'Thu Dec 24 00:00:00 2026',
    signals: SIGNALS,
    log: (...args) => logged.push(args),
    writeStderr: (s) => stderr.push(s),
    describeError: (e) => `described(${e?.message})`,
    // Gives up at once instead of after 30 seconds.
    timeoutMs: -1,
  }
  return { lock, logged, stderr, opts }
}

test('writes the owner record in the lock before fn and removes it with the lock', async () => {
  const { lock, logged, stderr, opts } = setup()
  const before = Date.now()
  const owner = await withClaudeDirLock(lock, () => parseOwner(fs.readFileSync(path.join(lock, OWNER_FILE), 'utf8')), opts)
  const after = Date.now()
  assert.equal(owner.pid, process.pid)
  assert.equal(owner.start, opts.ownStart)
  assert.ok(owner.takenAt >= before && owner.takenAt <= after, `takenAt ${owner.takenAt}`)
  assert.equal(fs.existsSync(lock), false)
  assert.deepEqual(logged, [])
  assert.deepEqual(stderr, [])
})

// Root can write a directory without the write permission.
test('logs that the owner record cannot be written, and runs fn', { skip: process.getuid?.() === 0 }, async () => {
  const { lock, logged, stderr, opts } = setup()
  // The lock is made by mkdir without a mode: the umask makes it read-only.
  // The umask is of the whole process: set it back whatever happens.
  const umask = process.umask(0o222)
  let got
  try {
    got = await withClaudeDirLock(lock, () => 'value', opts)
  } finally {
    process.umask(umask)
  }
  assert.equal(got, 'value')
  assert.equal(logged.length, 1)
  assert.equal(logged[0][0], 'cannot write the owner of the lock:')
  assert.match(logged[0][1], /EACCES/)
  assert.deepEqual(stderr, [])
  assert.equal(fs.existsSync(lock), false)
})

// That the lock changes while describeLock judges it can't be made without
// relying on time: the judge is replaced here only.
test('logs that the lock was taken again when it changed while it was judged', async () => {
  const { lock, logged, stderr, opts } = setup()
  fs.mkdirSync(lock)
  const judge = async (l) => {
    fs.rmdirSync(l)
    return { message: 'changed', changed: true }
  }
  assert.equal(await withClaudeDirLock(lock, () => 'value', { ...opts, judge }), 'value')
  assert.deepEqual(logged, [['took the lock again: it changed while it was judged after waiting']])
  assert.deepEqual(stderr, [])
  assert.equal(fs.existsSync(lock), false)
})

// describeLock judges it: the message tells that its owner is gone.
test('gives up with the message about the owner of the lock left behind', async () => {
  const { lock, logged, stderr, opts } = setup()
  fs.mkdirSync(lock)
  const owner = { pid: NO_SUCH_PID, start: 'Wed Dec 23 00:00:00 2026', takenAt: Date.parse('2026-12-23T00:00:00Z') }
  fs.writeFileSync(path.join(lock, OWNER_FILE), JSON.stringify(owner))
  let ran = false
  await assert.rejects(
    withClaudeDirLock(lock, () => {
      ran = true
    }, opts),
    (e) => e instanceof LockTimeoutError && e.message === lockTimeoutMessage(lock, owner, 'gone'),
  )
  assert.equal(ran, false)
  assert.deepEqual(logged, [])
  assert.deepEqual(stderr, [])
  assert.deepEqual(fs.readdirSync(lock), [OWNER_FILE])
})

test('reports the error of removing the lock to stderr and the log, and then throws the error of fn', async () => {
  const { lock, logged, stderr, opts } = setup()
  const error = new Error('work failed')
  await assert.rejects(
    withClaudeDirLock(lock, () => {
      // Left in the lock: removing it fails.
      fs.writeFileSync(path.join(lock, 'f'), '')
      throw error
    }, opts),
    (e) => e === error,
  )
  assert.equal(stderr.length, 1)
  assert.ok(stderr[0].startsWith(`sandbox: cannot remove the lock ${lock}: ENOTEMPTY`), stderr[0])
  assert.ok(stderr[0].endsWith('\n') && stderr[0].indexOf('\n') === stderr[0].length - 1, stderr[0])
  assert.equal(logged.length, 1)
  assert.equal(logged[0][0], 'cannot remove the lock:')
  assert.match(logged[0][1], /^described\(ENOTEMPTY/)
  assert.deepEqual(fs.readdirSync(lock), ['f'])
})

test('throws the error of removing the lock without reporting it when only that fails', async () => {
  const { lock, logged, stderr, opts } = setup()
  await assert.rejects(
    withClaudeDirLock(lock, () => {
      fs.writeFileSync(path.join(lock, 'f'), '')
    }, opts),
    { code: 'ENOTEMPTY' },
  )
  assert.deepEqual(logged, [])
  assert.deepEqual(stderr, [])
  assert.deepEqual(fs.readdirSync(lock), ['f'])
})

// ---------- with a signal: withClaudeDirLock in a child process ----------

// A signal stops the process, so these run withClaudeDirLock in a child, with
// the options o (JSON):
//   signal: fn sends it to itself
//   leaveFile: fn puts a file in the lock, so that removing it fails
//   fail: fn throws
// The child prints each call of log and writeStderr to stdout as a JSON line,
// synchronously, so that the lines are written before the signal stops it.
// describeError tells the code of the error rather than its message, which
// has the path of the lock.
const CHILD = `
import fs from 'node:fs'
import path from 'node:path'
import { withClaudeDirLock } from ${JSON.stringify(moduleUrl)}
const [lock, json] = process.argv.slice(1)
const o = JSON.parse(json)
const out = (...a) => fs.writeSync(1, JSON.stringify(a) + '\\n')
try {
  const got = await withClaudeDirLock(lock, () => {
    if (o.leaveFile) fs.writeFileSync(path.join(lock, 'f'), '')
    process.kill(process.pid, o.signal)
    if (o.fail) throw new Error('work failed')
    return 'value'
  }, {
    ownStart: 'Thu Dec 24 00:00:00 2026',
    signals: ${JSON.stringify(SIGNALS)},
    log: (...args) => out('log', ...args),
    writeStderr: (s) => out('stderr', s),
    describeError: (e) => \`described(\${e?.code ?? e?.message})\`,
    timeoutMs: -1,
  })
  out('returned', got)
} catch (e) {
  out('threw', e?.code ?? e?.message)
}
`

function runChild(lock, o) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD, lock, JSON.stringify(o)], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
    })
    child.on('error', reject)
    // close, not exit: exit may come before stdout is read to the end.
    child.on('close', (code, signal) => resolve({ code, signal, lines: out.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l)) }))
  })
}

// Not SIGQUIT: Bun dumps a core for it (see wc_test.yaml).
const received = (sig) => ['log', 'received', sig, 'while holding the lock; stopping after removing it']
const SIGNAL_CASES = [
  { name: 'fn and removing the lock succeed', o: { signal: 'SIGTERM' }, lines: [received('SIGTERM')], left: undefined },
  {
    name: 'fn fails',
    o: { signal: 'SIGINT', fail: true },
    lines: [received('SIGINT'), ['log', 'error in the lock:', 'described(work failed)']],
    left: undefined,
  },
  {
    name: 'removing the lock fails',
    o: { signal: 'SIGINT', leaveFile: true },
    lines: [received('SIGINT'), ['log', 'error in the lock:', 'described(ENOTEMPTY)']],
    left: ['f'],
  },
  {
    name: 'fn and removing the lock fail',
    o: { signal: 'SIGINT', leaveFile: true, fail: true },
    lines: [received('SIGINT'), ['log', 'error in the lock:', 'described(work failed)'], ['log', 'cannot remove the lock:', 'described(ENOTEMPTY)']],
    left: ['f'],
  },
]

// Nothing goes to stderr with a signal, even when removing the lock fails:
// unlike without a signal (see the test of both errors above).
for (const c of SIGNAL_CASES) {
  test(`a signal in the lock is logged with the errors, and stops it (${c.name})`, async () => {
    const lock = path.join(makeTmpdir('claude-dir-lock-test-'), 'claude-dir.lock')
    const r = await runChild(lock, c.o)
    assert.deepEqual(r.lines, c.lines)
    assert.equal(r.signal, c.o.signal)
    if (c.left === undefined) {
      assert.equal(fs.existsSync(lock), false)
    } else {
      // The owner record is removed before the lock.
      assert.deepEqual(fs.readdirSync(lock), c.left)
    }
  })
}

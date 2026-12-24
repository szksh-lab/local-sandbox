// What the launcher's lock writes to stderr and the log, and its owner
// record, with a real lock directory. withLock, withLockRetryOnChange and
// describeLock themselves are tested in lock.test.mjs and lock-owner.test.mjs.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { withClaudeDirLock } from '../lib/claude-dir-lock.mjs'
import { LockTimeoutError } from '../lib/lock.mjs'
import { OWNER_FILE, lockTimeoutMessage, parseOwner } from '../lib/lock-owner.mjs'
import { makeTmpdir } from './tmpdir.mjs'

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']
// Within the range parseOwner accepts, and no process has it.
const NO_SUCH_PID = 2147483647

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

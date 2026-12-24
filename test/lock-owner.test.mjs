import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { describeLock, lockErrorsOnSignal, lockTimeoutMessage, ownerRecord, ownerState, parseOwner, processStart } from '../lib/lock-owner.mjs'

const errno = (code) => Object.assign(new Error(code), { code })
const exitError = (code, extra = {}) => Object.assign(new Error(`exit ${code}`), { code, ...extra })

test('processStart: runs /bin/ps with a fixed env', async () => {
  let call
  const run = async (...args) => {
    call = args
    return { error: null, stdout: 'Thu Dec 24 01:47:08 2026    \n', stderr: '' }
  }
  assert.equal(await processStart(123, { run }), 'Thu Dec 24 01:47:08 2026')
  assert.equal(call[0], '/bin/ps')
  assert.deepEqual(call[1], ['-o', 'lstart=', '-p', '123'])
  assert.deepEqual(call[2].env, { PATH: '/usr/bin:/bin', TZ: 'UTC', LC_ALL: 'C' })
  assert.ok(call[2].timeout > 0)
})

test('processStart: null only for exit 1 without output', async () => {
  const of = (r) => processStart(1, { run: async () => r })
  assert.equal(await of({ error: exitError(1), stdout: '', stderr: '' }), null)
  assert.equal(await of({ error: exitError(1), stdout: '', stderr: 'ps: process id too large\n' }), undefined)
  assert.equal(await of({ error: exitError(2), stdout: '', stderr: '' }), undefined)
  assert.equal(await of({ error: errno('ENOENT'), stdout: '', stderr: '' }), undefined)
  assert.equal(await of({ error: exitError(null, { killed: true, signal: 'SIGTERM' }), stdout: '', stderr: '' }), undefined)
  assert.equal(await of({ error: null, stdout: '  \n', stderr: '' }), undefined)
})

test('processStart: the real ps', async () => {
  const a = await processStart(process.pid)
  assert.equal(typeof a, 'string')
  assert.equal(await processStart(process.pid), a)
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const pid = child.pid
  await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(await processStart(pid), null)
})

test('ownerRecord and parseOwner', () => {
  assert.deepEqual(parseOwner(ownerRecord({ pid: 12, start: 'S', takenAt: 1000 })), { pid: 12, start: 'S', takenAt: 1000 })
  assert.deepEqual(parseOwner(ownerRecord({ pid: 12, start: undefined, takenAt: 1000 })), { pid: 12, start: undefined, takenAt: 1000 })
  assert.equal(JSON.parse(ownerRecord({ pid: 12, start: undefined, takenAt: 1000 })).start, undefined)
})

test('parseOwner: broken records', () => {
  const bad = [
    undefined,
    '',
    '{',
    'null',
    '[]',
    '"x"',
    '{"takenAt":1}',
    '{"pid":0,"takenAt":1}',
    '{"pid":-1,"takenAt":1}',
    '{"pid":1.5,"takenAt":1}',
    '{"pid":"1","takenAt":1}',
    '{"pid":2147483648,"takenAt":1}',
    '{"pid":1}',
    '{"pid":1,"takenAt":-1}',
    '{"pid":1,"takenAt":1e300}',
    '{"pid":1,"takenAt":8640000000000001}',
    '{"pid":1,"takenAt":1,"start":""}',
    '{"pid":1,"takenAt":1,"start":5}',
  ]
  for (const text of bad) assert.equal(parseOwner(text), undefined, String(text))
})

test('ownerState', async () => {
  const owner = { pid: 5, start: 'S', takenAt: 1 }
  const ok = () => {}
  const throws = (e) => () => {
    throw e
  }
  const startOf = (v) => async () => v
  const cases = [
    [owner, throws(errno('ESRCH')), startOf('S'), 'gone'],
    [{ ...owner, start: undefined }, throws(errno('ESRCH')), startOf('S'), 'gone'],
    [owner, throws(new TypeError('bad pid')), startOf('S'), 'unknown'],
    [owner, ok, startOf('S'), 'running'],
    [owner, throws(errno('EPERM')), startOf('S'), 'running'],
    [owner, ok, startOf('T'), 'gone'],
    [owner, throws(errno('EPERM')), startOf('T'), 'gone'],
    [owner, ok, startOf(null), 'gone'],
    [owner, ok, startOf(undefined), 'unknown'],
    [{ ...owner, start: undefined }, ok, startOf('S'), 'unknown'],
  ]
  for (const [o, kill, so, want] of cases) assert.equal(await ownerState(o, { kill, startOf: so }), want)
})

test('lockTimeoutMessage', () => {
  const lock = "/h/it's me/claude-dir.lock"
  const q = `'/h/it'\\''s me/claude-dir.lock'`
  const owner = { pid: 7, start: 'S', takenAt: Date.UTC(2026, 11, 24, 1, 2, 3) }
  const t = '2026-12-24T01:02:03.000Z'
  assert.equal(lockTimeoutMessage(lock), `cannot take the lock ${lock}; remove it if no launcher is running`)
  assert.equal(lockTimeoutMessage(lock, owner, undefined), `cannot take the lock ${lock}; remove it if no launcher is running`)
  assert.equal(
    lockTimeoutMessage(lock, owner, 'gone'),
    `cannot take the lock ${lock}: the launcher that took it at ${t} (pid 7) is no longer running; remove the lock: rm -r ${q}`,
  )
  assert.equal(
    lockTimeoutMessage(lock, owner, 'running'),
    `cannot take the lock ${lock}: the launcher that took it at ${t} (pid 7) is still running; remove the lock only after it stops`,
  )
  assert.equal(
    lockTimeoutMessage(lock, owner, 'unknown'),
    `cannot take the lock ${lock} (taken at ${t} by pid 7); remove it if no launcher is running: rm -r ${q}`,
  )
})

test('describeLock: tells whether the lock changed, and then says nothing about an owner', async () => {
  const lock = '/s/claude-dir.lock'
  const plain = `cannot take the lock ${lock}; remove it if no launcher is running`
  const rec = ownerRecord({ pid: 5, start: 'S', takenAt: 1 })
  const other = ownerRecord({ pid: 6, start: 'S2', takenAt: 2 })
  const gone = () => {
    throw errno('ESRCH')
  }
  // Values returned by successive calls.
  const seq = (...vs) => {
    let i = 0
    return () => vs[Math.min(i++, vs.length - 1)]
  }
  const run = (inos, texts) => describeLock(lock, { inoOf: seq(...inos), readOwner: seq(...texts), kill: gone, startOf: async () => 'S' })

  const same = (message) => ({ message, changed: false })
  const changed = { message: plain, changed: true }
  const judged = await run([1, 1], [rec, rec])
  assert.equal(judged.changed, false)
  assert.match(judged.message, /is no longer running/)
  // No record: compared at the end too.
  assert.deepEqual(await run([1, 1], [undefined, undefined]), same(plain))
  assert.deepEqual(await run([1, 1], ['{', '{']), same(plain))
  // Removed before or while it was judged.
  assert.deepEqual(await run([undefined], [undefined]), changed)
  assert.deepEqual(await run([1, undefined], [rec, undefined]), changed)
  assert.deepEqual(await run([1, undefined], [undefined, undefined]), changed)
  // Taken again: another dir or another record.
  assert.deepEqual(await run([1, 2], [rec, other]), changed)
  assert.deepEqual(await run([1, 2], [rec, rec]), changed)
  assert.deepEqual(await run([1, 1], [rec, other]), changed)
  assert.deepEqual(await run([1, 2], [undefined, undefined]), changed)
  // Taken just before, and its record written while it was judged.
  assert.deepEqual(await run([1, 1], [undefined, rec]), changed)
})

test('lockErrorsOnSignal: the lines to log for each outcome of the work and of removing the lock', () => {
  const work = new Error('work failed')
  const rm = new Error('cannot remove')
  const lines = (outcome) => {
    const got = lockErrorsOnSignal(outcome)
    // The same error objects, not only equal ones.
    return got.map(([heading, error]) => [heading, error === work ? 'work' : error === rm ? 'rm' : error])
  }
  // Both succeeded.
  assert.deepEqual(lines({ error: undefined, rmError: undefined, failed: false }), [])
  // Only the work failed.
  assert.deepEqual(lines({ error: work, rmError: undefined, failed: true }), [['error in the lock:', 'work']])
  // The work threw undefined, and the lock was removed.
  assert.deepEqual(lines({ error: undefined, rmError: undefined, failed: true }), [])
  // Only removing the lock failed.
  assert.deepEqual(lines({ error: undefined, rmError: rm, failed: false }), [['error in the lock:', 'rm']])
  // Both failed: the work's first.
  assert.deepEqual(lines({ error: work, rmError: rm, failed: true }), [['error in the lock:', 'work'], ['cannot remove the lock:', 'rm']])
  // The work threw undefined, and removing the lock failed.
  assert.deepEqual(lines({ error: undefined, rmError: rm, failed: true }), [['cannot remove the lock:', 'rm']])
})

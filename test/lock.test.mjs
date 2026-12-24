import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { LockTimeoutError, withLock, withLockRetryOnChange } from '../lib/lock.mjs'
import { makeTmpdir } from './tmpdir.mjs'

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']
const moduleUrl = pathToFileURL(path.join(import.meta.dirname, '../lib/lock.mjs')).href
// Long enough never to be reached where the lock is taken or given up at once.
const LONG = 10_000

const tmpdir = () => makeTmpdir('lock-test-')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------- without a signal: withLock called in the test process ----------

test('returns the value of fn and removes the lock', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const listeners = SIGNALS.map((s) => process.listenerCount(s))
  const got = await withLock(lock, () => {
    assert.equal(fs.statSync(lock).isDirectory(), true)
    return 'value'
  }, { signals: SIGNALS, timeoutMs: LONG })
  assert.equal(got, 'value')
  assert.equal(fs.existsSync(lock), false)
  assert.deepEqual(SIGNALS.map((s) => process.listenerCount(s)), listeners)
})

test('throws the error of fn and removes the lock', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const error = new Error('work failed')
  await assert.rejects(withLock(lock, () => {
    throw error
  }, { signals: SIGNALS, timeoutMs: LONG }), (e) => e === error)
  assert.equal(fs.existsSync(lock), false)
})

test('throws the error of removing the lock when only that fails', async () => {
  const lock = path.join(tmpdir(), 'lock')
  let reported = false
  await assert.rejects(withLock(lock, () => {
    fs.writeFileSync(path.join(lock, 'f'), '')
  }, {
    signals: SIGNALS,
    timeoutMs: LONG,
    onRemoveError: async () => {
      reported = true
    },
  }), { code: 'ENOTEMPTY' })
  assert.equal(reported, false)
  assert.equal(fs.existsSync(path.join(lock, 'f')), true)
})

test('reports the error of removing the lock and then throws the error of fn when both fail', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const error = new Error('work failed')
  let reported
  await assert.rejects(withLock(lock, () => {
    fs.writeFileSync(path.join(lock, 'f'), '')
    throw error
  }, {
    signals: SIGNALS,
    timeoutMs: LONG,
    onRemoveError: async (rmError) => {
      // Finishes later than the throw would if withLock did not wait for it.
      await sleep(50)
      reported = rmError
    },
  }), (e) => e === error)
  assert.equal(reported?.code, 'ENOTEMPTY')
  assert.equal(fs.existsSync(path.join(lock, 'f')), true)
})

test('runs onTaken after taking the lock and before fn, and beforeRemove before removing it', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const calls = []
  await withLock(lock, () => {
    calls.push('fn')
  }, {
    signals: SIGNALS,
    timeoutMs: LONG,
    onTaken: () => {
      // The signals are held off already.
      calls.push(`onTaken lock=${fs.existsSync(lock)} handlers=${process.listenerCount('SIGTERM')}`)
      fs.writeFileSync(path.join(lock, 'owner'), '')
    },
    beforeRemove: () => {
      calls.push(`beforeRemove lock=${fs.existsSync(lock)}`)
      fs.rmSync(path.join(lock, 'owner'))
    },
  })
  assert.deepEqual(calls, [`onTaken lock=true handlers=${process.listenerCount('SIGTERM') + 1}`, 'fn', 'beforeRemove lock=true'])
  assert.equal(fs.existsSync(lock), false)
})

test('an error of onTaken is the error of fn, which does not run', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const error = new Error('onTaken failed')
  let ran = false
  await assert.rejects(withLock(lock, () => {
    ran = true
  }, {
    signals: SIGNALS,
    timeoutMs: LONG,
    onTaken: () => {
      throw error
    },
  }), (e) => e === error)
  assert.equal(ran, false)
  assert.equal(fs.existsSync(lock), false)
})

test('an error of beforeRemove is the error of removing the lock, which is left', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const error = new Error('beforeRemove failed')
  await assert.rejects(withLock(lock, () => 'value', {
    signals: SIGNALS,
    timeoutMs: LONG,
    beforeRemove: () => {
      throw error
    },
  }), (e) => e === error)
  assert.equal(fs.statSync(lock).isDirectory(), true)
})

test('waits while another holds the lock, and takes it once removed', async () => {
  const lock = path.join(tmpdir(), 'lock')
  fs.mkdirSync(lock)
  // withLock blocks the event loop while waiting (Atomics.wait), so another
  // process removes the lock. spawn has started it when it returns.
  const remover = spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").rmdirSync(process.argv[1]), 200)', lock], { stdio: 'inherit' })
  const exited = new Promise((resolve) => remover.on('exit', resolve))
  const got = await withLock(lock, () => 'value', { signals: SIGNALS, timeoutMs: LONG })
  assert.equal(await exited, 0)
  assert.equal(got, 'value')
  assert.equal(fs.existsSync(lock), false)
})

test('gives up after timeoutMs without running fn or touching the lock of another', async () => {
  const lock = path.join(tmpdir(), 'lock')
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock, 'f'), '')
  let ran = false
  await assert.rejects(withLock(lock, () => {
    ran = true
  }, { signals: SIGNALS, timeoutMs: 300 }), (e) => e instanceof LockTimeoutError && e.lock === lock && e.message === `cannot take the lock ${lock}; remove it if no launcher is running`)
  assert.equal(ran, false)
  assert.equal(fs.existsSync(path.join(lock, 'f')), true)
})

test('a negative timeoutMs gives up at once, without waiting', async () => {
  const lock = path.join(tmpdir(), 'lock')
  fs.mkdirSync(lock)
  const start = Date.now()
  await assert.rejects(withLock(lock, () => {}, { signals: SIGNALS, timeoutMs: -1 }), LockTimeoutError)
  // Less than one wait between tries (100ms).
  assert.ok(Date.now() - start < 90, `took ${Date.now() - start}ms`)
  assert.equal(fs.existsSync(lock), true)
})

test('a negative timeoutMs takes a free lock', async () => {
  const lock = path.join(tmpdir(), 'lock')
  assert.equal(await withLock(lock, () => 'value', { signals: SIGNALS, timeoutMs: -1 }), 'value')
  assert.equal(fs.existsSync(lock), false)
})

// ---------- withLockRetryOnChange ----------

// Records the calls of the hooks, in order.
function retrySetup(judgeResults, { onJudge = () => {} } = {}) {
  const calls = []
  let i = 0
  const opts = {
    signals: SIGNALS,
    timeoutMs: -1,
    onTaken: () => calls.push('onTaken'),
  }
  const hooks = {
    judge: async (lock) => {
      calls.push('judge')
      onJudge(lock)
      return judgeResults[i++]
    },
    onRetaken: () => calls.push('onRetaken'),
  }
  const fn = () => {
    calls.push('fn')
    return 'value'
  }
  return { calls, opts, hooks, fn }
}

test('withLockRetryOnChange: takes a free lock without judging it', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const { calls, opts, hooks, fn } = retrySetup([])
  assert.equal(await withLockRetryOnChange(lock, fn, opts, hooks), 'value')
  assert.deepEqual(calls, ['onTaken', 'fn'])
})

test('withLockRetryOnChange: gives up with the message of the one judgement when the lock did not change', async () => {
  const lock = path.join(tmpdir(), 'lock')
  fs.mkdirSync(lock)
  const { calls, opts, hooks, fn } = retrySetup([{ message: 'left behind', changed: false }])
  await assert.rejects(withLockRetryOnChange(lock, fn, opts, hooks), (e) => e instanceof LockTimeoutError && e.lock === lock && e.message === 'left behind')
  assert.deepEqual(calls, ['judge'])
  assert.equal(fs.existsSync(lock), true)
})

test('withLockRetryOnChange: takes the lock once more when it changed and was removed', async () => {
  const lock = path.join(tmpdir(), 'lock')
  fs.mkdirSync(lock)
  const { calls, opts, hooks, fn } = retrySetup([{ message: 'changed', changed: true }], { onJudge: (l) => fs.rmdirSync(l) })
  assert.equal(await withLockRetryOnChange(lock, fn, opts, hooks), 'value')
  assert.deepEqual(calls, ['judge', 'onTaken', 'onRetaken', 'fn'])
  assert.equal(fs.existsSync(lock), false)
})

test('withLockRetryOnChange: the try once more does not wait, even with a long timeoutMs', async () => {
  const lock = path.join(tmpdir(), 'lock')
  fs.mkdirSync(lock)
  const judgedAt = []
  const { calls, opts, hooks, fn } = retrySetup(
    [
      { message: 'changed', changed: true },
      { message: 'busy', changed: false },
    ],
    { onJudge: () => judgedAt.push(Date.now()) },
  )
  // The first try waits timeoutMs (300ms) before the first judgement. The
  // second must not wait at all: the two judgements are less than one step
  // of the wait (RETRY_MS of lib/lock.mjs, 100ms) apart. Not the whole time,
  // which a slow runner stretches however the second try behaves.
  const start = Date.now()
  await assert.rejects(withLockRetryOnChange(lock, fn, { ...opts, timeoutMs: 300 }, hooks), (e) => e instanceof LockTimeoutError && e.message === 'busy')
  assert.deepEqual(calls, ['judge', 'judge'])
  assert.ok(judgedAt[0] - start >= 300, `judged first after ${judgedAt[0] - start}ms`)
  assert.ok(judgedAt[1] - judgedAt[0] < 100, `judged again after ${judgedAt[1] - judgedAt[0]}ms`)
})

test('withLockRetryOnChange: tries once more only, and gives up with the second message even if the lock changed again', async () => {
  const lock = path.join(tmpdir(), 'lock')
  fs.mkdirSync(lock)
  const { calls, opts, hooks, fn } = retrySetup([
    { message: 'changed', changed: true },
    { message: 'changed again', changed: true },
  ])
  await assert.rejects(withLockRetryOnChange(lock, fn, opts, hooks), (e) => e instanceof LockTimeoutError && e.message === 'changed again')
  assert.deepEqual(calls, ['judge', 'judge'])
  assert.equal(fs.existsSync(lock), true)
})

test('withLockRetryOnChange: an error other than the timeout is thrown without judging', async () => {
  const lock = path.join(tmpdir(), 'no-such-dir', 'lock')
  const { calls, opts, hooks, fn } = retrySetup([])
  await assert.rejects(withLockRetryOnChange(lock, fn, opts, hooks), (e) => e.code === 'ENOENT')
  assert.deepEqual(calls, [])
})

test('throws at once when the lock cannot be created for another reason', async () => {
  const lock = path.join(tmpdir(), 'missing', 'lock')
  let ran = false
  const start = Date.now()
  await assert.rejects(withLock(lock, () => {
    ran = true
  }, { signals: SIGNALS, timeoutMs: LONG }), { code: 'ENOENT' })
  assert.ok(Date.now() - start < LONG / 2)
  assert.equal(ran, false)
})

// ---------- with a signal: withLock in a child process ----------

// A child running withLock with the options o (JSON):
//   awaitChild: await a child process before the lock, as the launcher does (git)
//   readyBefore: print ready just before withLock (to send a signal while it waits)
//   self: signals fn sends to itself, in this order
//   waitSent: fn prints ready and stays until the parent creates the file sent
//   leaveFile: fn puts a file in the lock, so that removing it fails
//   fail: fn throws
//   failUndefined: fn throws undefined
// fn prints ran. onSignal and onRemoveError wait a little and then print what
// they got, so that the line is lost if withLock does not wait for them.
const CHILD = `
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { withLock } from ${JSON.stringify(moduleUrl)}
const [lock, sent, json] = process.argv.slice(1)
const o = JSON.parse(json)
const out = (s) => fs.writeSync(1, s + '\\n')
if (o.awaitChild) await new Promise((r) => execFile(process.execPath, ['-e', ''], r))
if (o.readyBefore) out('ready')
try {
  const got = await withLock(lock, () => {
    if (o.leaveFile) fs.writeFileSync(path.join(lock, 'f'), '')
    for (const sig of o.self ?? []) process.kill(process.pid, sig)
    if (o.waitSent) {
      out('ready')
      const end = Date.now() + ${LONG}
      while (Date.now() < end && !fs.existsSync(sent)) {}
    } else {
      const end = Date.now() + 50
      while (Date.now() < end) {}
    }
    out('ran')
    if (o.fail) throw new Error('work failed')
    if (o.failUndefined) throw undefined
    return 'value'
  }, {
    signals: ${JSON.stringify(SIGNALS)},
    timeoutMs: o.timeoutMs ?? ${LONG},
    onSignal: async (sig, { error, rmError, failed }) => {
      await new Promise((r) => setTimeout(r, 50))
      out(\`signal \${sig} failed=\${failed} error=\${error?.message ?? '-'} rm=\${rmError?.code ?? '-'}\`)
    },
    // Never called when a signal stops it: the lines would be lost then.
    onRemoveError: async (rmError) => {
      await new Promise((r) => setTimeout(r, 50))
      out(\`removeError \${rmError?.code ?? '-'}\`)
    },
  })
  out('returned ' + got)
} catch (e) {
  out('threw ' + (e?.code ?? e?.message))
}
`

function runChild(lock, o, onReady) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD, lock, `${lock}.sent`, JSON.stringify(o)], { stdio: ['ignore', 'pipe', 'inherit'] })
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

for (const awaitChild of [false, true]) {
  const name = awaitChild ? 'after a child process' : 'at the top level'
  test(`a signal sent to itself in the lock stops it after removing the lock (${name})`, async () => {
    const lock = path.join(tmpdir(), 'lock')
    const r = await runChild(lock, { awaitChild, self: ['SIGTERM'] })
    assert.equal(r.signal, 'SIGTERM')
    assert.equal(r.out, 'ran\nsignal SIGTERM failed=false error=- rm=-\n')
    assert.equal(fs.existsSync(lock), false)
  })
}

for (const sig of SIGNALS) {
  test(`${sig} from outside in the lock stops it after removing the lock`, async () => {
    const lock = path.join(tmpdir(), 'lock')
    const r = await runChild(lock, { awaitChild: true, waitSent: true }, (child) => {
      child.kill(sig)
      fs.writeFileSync(`${lock}.sent`, '')
    })
    assert.equal(r.signal, sig)
    assert.equal(r.out, `ready\nran\nsignal ${sig} failed=false error=- rm=-\n`)
    assert.equal(fs.existsSync(lock), false)
  })
}

test('a signal wins over the error of fn, which goes to onSignal', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const r = await runChild(lock, { self: ['SIGINT'], fail: true })
  assert.equal(r.signal, 'SIGINT')
  assert.equal(r.out, 'ran\nsignal SIGINT failed=true error=work failed rm=-\n')
  assert.equal(fs.existsSync(lock), false)
})

test('a signal wins over the error of removing the lock, which goes to onSignal', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const r = await runChild(lock, { self: ['SIGINT'], leaveFile: true })
  assert.equal(r.signal, 'SIGINT')
  assert.equal(r.out, 'ran\nsignal SIGINT failed=false error=- rm=ENOTEMPTY\n')
  assert.equal(fs.existsSync(path.join(lock, 'f')), true)
})

test('a signal wins over both errors, which go to onSignal apart', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const r = await runChild(lock, { self: ['SIGINT'], leaveFile: true, fail: true })
  assert.equal(r.signal, 'SIGINT')
  assert.equal(r.out, 'ran\nsignal SIGINT failed=true error=work failed rm=ENOTEMPTY\n')
  assert.equal(fs.existsSync(path.join(lock, 'f')), true)
})

// fn's error is then undefined itself: failed tells that fn threw.
test('a signal wins over fn throwing undefined and the error of removing the lock', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const r = await runChild(lock, { self: ['SIGINT'], leaveFile: true, failUndefined: true })
  assert.equal(r.signal, 'SIGINT')
  assert.equal(r.out, 'ran\nsignal SIGINT failed=true error=- rm=ENOTEMPTY\n')
  assert.equal(fs.existsSync(path.join(lock, 'f')), true)
})

// Sent to itself: a signal reaches the thread sending it, so they arrive in
// the order sent (from outside, another thread of node may take the later
// one first). The larger number first, so that keeping the last or the
// smallest fails.
test('of two signals, the first one stops it', async () => {
  const lock = path.join(tmpdir(), 'lock')
  const r = await runChild(lock, { self: ['SIGTERM', 'SIGINT'] })
  assert.equal(r.signal, 'SIGTERM')
  assert.equal(r.out, 'ran\nsignal SIGTERM failed=false error=- rm=-\n')
  assert.equal(fs.existsSync(lock), false)
})

for (const sig of SIGNALS) {
  test(`${sig} while waiting for the lock stops it at once, leaving the lock of another`, async () => {
    const lock = path.join(tmpdir(), 'lock')
    fs.mkdirSync(lock)
    let sentAt
    const r = await runChild(lock, { readyBefore: true }, (child) => {
      // ready comes just before withLock: give the child time to start
      // waiting, or the signal may come before withLock and test nothing.
      setTimeout(() => {
        sentAt = Date.now()
        child.kill(sig)
      }, 300)
    })
    // Deferred until the timeout instead, it would take LONG.
    assert.ok(Date.now() - sentAt < LONG / 2)
    assert.equal(r.signal, sig)
    assert.equal(r.out, 'ready\n')
    assert.equal(fs.statSync(lock).isDirectory(), true)
  })
}

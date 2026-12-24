import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HangupWatch, WHY_INPUT_END, WHY_OUTPUT_FAILED, passHup, pollsTerminal } from '../lib/hangup.mjs'

// A clock moved by hand, and a probe answered by hand.
function setup() {
  let now = 0
  let timers = []
  const sent = []
  const logs = []
  const probes = []
  // Which probe each entry of probes is: 'all' (the constructor's) or 'poll'.
  const kinds = []
  const pollProbe = () =>
    new Promise((resolve) => {
      probes.push(resolve)
      kinds.push('poll')
    })
  const watch = new HangupWatch({
    probe: () =>
      new Promise((resolve) => {
        probes.push(resolve)
        kinds.push('all')
      }),
    kill: (sig) => sent.push(`${now}:${sig}`),
    log: (...a) => logs.push(a.join(' ')),
    setTimeout: (fn, ms) => {
      const t = { at: now + ms, fn }
      timers.push(t)
      return t
    },
    clearTimeout: (t) => {
      timers = timers.filter((x) => x !== t)
    },
  })
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  return {
    watch,
    sent,
    logs,
    probes,
    kinds,
    pollProbe,
    now: () => now,
    // Answer the oldest probe still waiting: true (gone), false (alive), or
    // the result itself.
    async answer(gone) {
      assert.ok(probes.length > 0, 'no probe is running')
      probes.shift()(typeof gone === 'boolean' ? { state: gone ? 'gone' : 'alive' } : gone)
      await settle()
    },
    async advance(ms) {
      const until = now + ms
      for (;;) {
        timers.sort((a, b) => a.at - b.at)
        const t = timers[0]
        if (!t || t.at > until) break
        timers.shift()
        now = t.at
        t.fn()
        await settle()
      }
      now = until
    },
    pendingTimers: () => timers.length,
  }
}

test('a live terminal ends nothing', async () => {
  const s = setup()
  s.watch.check()
  await s.answer(false)
  await s.advance(10000)
  assert.deepEqual(s.sent, [])
  assert.equal(s.watch.detected, false)
  assert.equal(s.probes.length, 0)
})

test('a gone terminal: SIGHUP at once, SIGTERM after 2 seconds, SIGKILL 3 seconds later', async () => {
  const s = setup()
  s.watch.check()
  await s.answer(true)
  assert.equal(s.watch.detected, true)
  await s.advance(10000)
  assert.deepEqual(s.sent, ['0:SIGHUP', '0:SIGCONT', '2000:SIGTERM', '2000:SIGCONT', '5000:SIGKILL'])
})

test('after the launcher passed SIGHUP, it is not sent again', async () => {
  const s = setup()
  s.watch.check({ retry: true, hup: true })
  await s.answer(true)
  await s.advance(10000)
  assert.deepEqual(s.sent, ['2000:SIGTERM', '2000:SIGCONT', '5000:SIGKILL'])
})

test('stop() before the signals sends nothing', async () => {
  const s = setup()
  s.watch.check()
  await s.answer(true)
  s.watch.stop()
  await s.advance(10000)
  assert.deepEqual(s.sent, ['0:SIGHUP', '0:SIGCONT'])
  assert.equal(s.pendingTimers(), 0)
})

test('a probe that returns after stop() is only logged', async () => {
  const s = setup()
  s.watch.check({ retry: true, hup: true })
  s.watch.stop()
  await s.answer(true)
  await s.advance(10000)
  assert.deepEqual(s.sent, [])
  assert.deepEqual(s.logs, ['hangup: check (SIGHUP): gone'])
  assert.equal(s.watch.detected, false)
})

test('a check during a probe probes again afterwards', async () => {
  const s = setup()
  s.watch.check()
  s.watch.check()
  s.watch.check()
  assert.equal(s.probes.length, 1)
  await s.answer(false)
  // One more for the checks while it ran.
  assert.equal(s.probes.length, 1)
  await s.answer(true)
  assert.equal(s.watch.detected, true)
})

test('after SIGHUP the terminal is checked again every second, five times', async () => {
  const s = setup()
  s.watch.check({ retry: true, hup: true })
  await s.answer(false)
  for (let i = 0; i < 5; i++) {
    assert.equal(s.probes.length, 0)
    await s.advance(1000)
    assert.equal(s.probes.length, 1)
    await s.answer(false)
  }
  await s.advance(10000)
  assert.equal(s.probes.length, 0)
  assert.deepEqual(s.sent, [])
})

test('a retry that finds the terminal gone ends the command without another SIGHUP', async () => {
  const s = setup()
  s.watch.check({ retry: true, hup: true })
  await s.answer(false)
  await s.advance(1000)
  await s.answer(true)
  await s.advance(10000)
  assert.deepEqual(s.sent, ['3000:SIGTERM', '3000:SIGCONT', '6000:SIGKILL'])
})

test('a SIGHUP found to be no hang-up does not count for a later one', async () => {
  const s = setup()
  // kill -HUP while the terminal is there.
  s.watch.check({ retry: true, hup: true })
  await s.answer(false)
  for (let i = 0; i < 5; i++) {
    await s.advance(1000)
    await s.answer(false)
  }
  // Later the output fails: the command has got no SIGHUP for this one.
  s.watch.check()
  await s.answer(true)
  await s.advance(10000)
  assert.deepEqual(s.sent, ['5000:SIGHUP', '5000:SIGCONT', '7000:SIGTERM', '7000:SIGCONT', '10000:SIGKILL'])
})

test('once the terminal is found gone, it is not checked again', async () => {
  const s = setup()
  s.watch.check()
  await s.answer(true)
  s.watch.check({ retry: true, hup: true })
  assert.equal(s.probes.length, 0)
})

test('a probe that throws counts as a live terminal', async () => {
  const sent = []
  const watch = new HangupWatch({
    probe: async () => {
      throw new Error('boom')
    },
    kill: (sig) => sent.push(sig),
  })
  watch.check()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(watch.detected, false)
  assert.deepEqual(sent, [])
  watch.stop()
})

test('passHup: SIGHUP is passed unless the terminal was found gone, and without a watch', async () => {
  assert.equal(passHup(undefined), true)
  const s = setup()
  assert.equal(passHup(s.watch), true)
  s.watch.check()
  await s.answer(true)
  assert.equal(passHup(s.watch), false)
  s.watch.stop()
})

test('poll: checks with its own probe every interval while the terminal is there', async () => {
  const s = setup()
  s.watch.poll(5000, s.pollProbe)
  await s.advance(4999)
  assert.equal(s.probes.length, 0)
  for (let i = 0; i < 3; i++) {
    await s.advance(5000 - (s.now() % 5000))
    assert.equal(s.probes.length, 1)
    await s.answer(false)
  }
  assert.deepEqual(s.kinds, ['poll', 'poll', 'poll'])
  assert.deepEqual(s.sent, [])
  assert.deepEqual(s.logs, [])
})

test('poll: a gone terminal is ended as for other triggers, and polling stops', async () => {
  const s = setup()
  s.watch.poll(5000, s.pollProbe)
  await s.advance(5000)
  await s.answer(true)
  assert.equal(s.watch.detected, true)
  await s.advance(20000)
  assert.deepEqual(s.sent, ['5000:SIGHUP', '5000:SIGCONT', '7000:SIGTERM', '7000:SIGCONT', '10000:SIGKILL'])
  assert.equal(s.probes.length, 0)
  assert.equal(s.pendingTimers(), 0)
})

test('poll: no probe after stop, and no timer left', async () => {
  const s = setup()
  s.watch.poll(5000, s.pollProbe)
  await s.advance(5000)
  await s.answer(false)
  s.watch.stop()
  assert.equal(s.pendingTimers(), 0)
  await s.advance(20000)
  assert.equal(s.probes.length, 0)
})

test('poll: does nothing after stop or detection', async () => {
  const s = setup()
  s.watch.stop()
  s.watch.poll(5000, s.pollProbe)
  assert.equal(s.pendingTimers(), 0)
  const t = setup()
  t.watch.check()
  await t.answer(true)
  t.watch.poll(5000, t.pollProbe)
  await t.advance(20000)
  assert.deepEqual(t.kinds, ['all'])
})

test('poll: a tick while a probe runs is skipped, not queued', async () => {
  const s = setup()
  s.watch.poll(5000, s.pollProbe)
  await s.advance(5000)
  await s.advance(5000)
  assert.equal(s.probes.length, 1)
  await s.answer(false)
  assert.equal(s.probes.length, 0)
  await s.advance(5000)
  assert.deepEqual(s.kinds, ['poll', 'poll'])
  await s.answer(false)
})

test('poll: a trigger during a poll probe checks again with the full probe', async () => {
  const s = setup()
  s.watch.poll(5000, s.pollProbe)
  await s.advance(5000)
  s.watch.check()
  await s.answer(false)
  assert.deepEqual(s.kinds, ['poll', 'all'])
  await s.answer(false)
  assert.deepEqual(s.sent, [])
})

test('poll: ticks during the retries after SIGHUP do not add a chain of retries', async () => {
  const s = setup()
  s.watch.poll(5000, s.pollProbe)
  await s.advance(3500)
  s.watch.check({ retry: true, hup: true })
  const at = []
  for (;;) {
    if (s.probes.length === 0) {
      if (s.pendingTimers() === 1 && at.length > 0) break
      await s.advance(500)
      continue
    }
    at.push(`${s.now()}:${s.kinds[s.kinds.length - 1]}`)
    await s.answer(false)
  }
  // The first check and 5 retries, a second apart, all with the full probe;
  // the ticks at 5000 and 10000 are skipped.
  assert.deepEqual(at.slice(0, 6), ['3500:all', '4500:all', '5500:all', '6500:all', '7500:all', '8500:all'])
  // Then polling goes on.
  assert.equal(at.length, 6)
  await s.advance(10000 - s.now())
  assert.equal(s.kinds[s.kinds.length - 1], 'poll')
  await s.answer(false)
  s.watch.stop()
  assert.equal(s.pendingTimers(), 0)
  assert.deepEqual(s.sent, [])
})

test('poll: after the retries find the terminal there, a poll that finds it gone sends SIGHUP', async () => {
  const s = setup()
  s.watch.poll(5000, s.pollProbe)
  s.watch.check({ retry: true, hup: true })
  for (let i = 0; i < 6; i++) {
    if (s.probes.length === 0) await s.advance(1000)
    await s.answer(false)
  }
  await s.advance(10000 - s.now())
  assert.equal(s.kinds[s.kinds.length - 1], 'poll')
  await s.answer(true)
  assert.deepEqual(s.sent.slice(0, 2), ['10000:SIGHUP', '10000:SIGCONT'])
})

// The lines of the checks, without the ones of ending the command.
const checks = (s) => s.logs.filter((l) => l.startsWith('hangup: check '))

test('log: each check is logged with its trigger and result', async () => {
  const s = setup()
  s.watch.check({ why: WHY_INPUT_END })
  await s.answer(false)
  s.watch.check({ why: 'x' })
  await s.answer({ state: 'unknown', reason: 'write failed: EBADF' })
  s.watch.check({ why: 'y' })
  await s.answer(true)
  assert.deepEqual(s.logs, [
    'hangup: check (end of the terminal input): alive',
    'hangup: check (x): cannot tell: write failed: EBADF',
    'hangup: check (y): gone',
    'hangup: the terminal is gone; ending the command',
    'hangup: SIGHUP to the command',
  ])
  s.watch.stop()
})

test('log: a probe that throws is logged as cannot tell, with the message', async () => {
  const logs = []
  const watch = new HangupWatch({
    probe: async () => {
      throw new Error('boom')
    },
    kill: () => {},
    log: (...a) => logs.push(a.join(' ')),
  })
  watch.check({ why: 'x' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(logs, ['hangup: check (x): cannot tell: boom'])
  watch.stop()
})

test('log: SIGHUP and its five retries are numbered', async () => {
  const s = setup()
  s.watch.check({ retry: true, hup: true })
  await s.answer(false)
  for (let i = 0; i < 5; i++) {
    await s.advance(1000)
    await s.answer({ state: 'unknown', reason: 'write failed: EBADF' })
  }
  await s.advance(10000)
  assert.deepEqual(checks(s), [
    'hangup: check (SIGHUP): alive',
    ...[1, 2, 3, 4, 5].map((n) => `hangup: check (SIGHUP, retry ${n}/5): cannot tell: write failed: EBADF`),
  ])
})

test('log: the triggers that came during a probe are joined in the next check', async () => {
  const s = setup()
  s.watch.check({ why: 'x' })
  s.watch.check({ why: WHY_OUTPUT_FAILED })
  s.watch.check({ why: WHY_INPUT_END })
  s.watch.check({ why: WHY_OUTPUT_FAILED })
  await s.answer(false)
  await s.answer(false)
  assert.deepEqual(checks(s), ['hangup: check (x): alive', 'hangup: check (output to the terminal failed, end of the terminal input): alive'])
})

test('log: a trigger during the probe that finds the terminal gone has no line', async () => {
  const s = setup()
  s.watch.check({ retry: true, hup: true })
  s.watch.check({ why: WHY_INPUT_END })
  await s.answer(true)
  await s.advance(10000)
  assert.deepEqual(s.logs, ['hangup: check (SIGHUP): gone', 'hangup: the terminal is gone; ending the command', 'hangup: SIGTERM to the command', 'hangup: SIGKILL to the command'])
})

test('log: a check during the wait for a retry takes its place, and the number skips it', async () => {
  const s = setup()
  s.watch.check({ retry: true, hup: true })
  await s.answer(false)
  await s.advance(500)
  // Logged though it repeats nothing: it is in the SIGHUP chain.
  s.watch.check({ why: WHY_OUTPUT_FAILED })
  await s.answer(false)
  for (let i = 0; i < 4; i++) {
    await s.advance(1000)
    await s.answer(false)
  }
  await s.advance(10000)
  assert.equal(s.probes.length, 0)
  assert.deepEqual(checks(s), [
    'hangup: check (SIGHUP): alive',
    'hangup: check (output to the terminal failed): alive',
    ...[2, 3, 4, 5].map((n) => `hangup: check (SIGHUP, retry ${n}/5): alive`),
  ])
})

test('log: a check for a trigger during a probe does not skip a number, and none goes past 5', async () => {
  const s = setup()
  s.watch.check({ retry: true, hup: true })
  s.watch.check({ why: WHY_OUTPUT_FAILED })
  await s.answer(false)
  await s.answer(false)
  for (let i = 0; i < 5; i++) {
    await s.advance(1000)
    await s.answer(false)
  }
  await s.advance(10000)
  assert.equal(s.probes.length, 0)
  assert.deepEqual(checks(s), [
    'hangup: check (SIGHUP): alive',
    'hangup: check (output to the terminal failed): alive',
    ...[1, 2, 3, 4, 5].map((n) => `hangup: check (SIGHUP, retry ${n}/5): alive`),
  ])
})

test('log: a check during the wait for the last retry is logged, and after the chain the same result is not', async () => {
  const s = setup()
  s.watch.check({ retry: true, hup: true })
  await s.answer(false)
  for (let i = 0; i < 4; i++) {
    await s.advance(1000)
    await s.answer(false)
  }
  // Waiting for retry 5/5.
  await s.advance(500)
  s.watch.check({ why: WHY_OUTPUT_FAILED })
  await s.answer(false)
  await s.advance(10000)
  assert.equal(s.probes.length, 0)
  // The chain is over: the same result of failed output is not logged again.
  s.watch.check({ why: WHY_OUTPUT_FAILED })
  await s.answer(false)
  const lines = checks(s)
  assert.equal(lines.length, 6)
  assert.equal(lines[5], 'hangup: check (output to the terminal failed): alive')
})

test('log: failed output is logged the first time and when the result changes', async () => {
  const s = setup()
  const results = [false, false, { state: 'unknown', reason: 'no answer in 2s' }, { state: 'unknown', reason: 'no answer in 2s' }, false, false]
  for (const r of results) {
    s.watch.check({ why: WHY_OUTPUT_FAILED })
    await s.answer(r)
  }
  // Joined with a trigger that does not repeat: logged.
  s.watch.check({ why: WHY_OUTPUT_FAILED })
  s.watch.check({ why: WHY_INPUT_END })
  await s.answer(false)
  await s.answer(false)
  assert.deepEqual(checks(s), [
    'hangup: check (output to the terminal failed): alive',
    'hangup: check (output to the terminal failed): cannot tell: no answer in 2s',
    'hangup: check (output to the terminal failed): alive',
    'hangup: check (end of the terminal input): alive',
  ])
})

test('log: polling logs no live terminal, and a result only when it changes', async () => {
  const s = setup()
  s.watch.poll(5000, s.pollProbe)
  const results = [false, { state: 'unknown', reason: 'perl failed' }, { state: 'unknown', reason: 'perl failed' }, false, false, true]
  for (const r of results) {
    await s.advance(5000 - (s.now() % 5000))
    await s.answer(r)
  }
  assert.deepEqual(checks(s), ['hangup: check (every 5s): cannot tell: perl failed', 'hangup: check (every 5s): alive', 'hangup: check (every 5s): gone'])
  s.watch.stop()
})

test('log: a poll running when SIGHUP comes is not part of the SIGHUP chain', async () => {
  const s = setup()
  s.watch.poll(5000, s.pollProbe)
  await s.advance(5000)
  s.watch.check({ retry: true, hup: true })
  await s.answer(false)
  await s.answer(false)
  assert.deepEqual(checks(s), ['hangup: check (SIGHUP): alive'])
  s.watch.stop()
})

test('log: a poll that returns after stop() follows the rule of repeats', async () => {
  const s = setup()
  s.watch.poll(5000, s.pollProbe)
  await s.advance(5000)
  s.watch.stop()
  await s.answer(false)
  assert.deepEqual(s.logs, [])
})

test('pollsTerminal', () => {
  const rows = [
    // pty mode: the end of the input tells
    [{ ptyMode: true, nohup: false, stdoutTTY: true, stderrTTY: true }, false],
    // sbx cmd &!, sbx cmd < file
    [{ ptyMode: false, nohup: false, stdoutTTY: true, stderrTTY: true }, true],
    // sbx cmd > log &! (stderr is the terminal)
    [{ ptyMode: false, nohup: false, stdoutTTY: false, stderrTTY: true }, true],
    // sbx cmd 2> log &!
    [{ ptyMode: false, nohup: false, stdoutTTY: true, stderrTTY: false }, true],
    // sbx cmd > log 2>&1 &! (stdin only), CI (no terminal)
    [{ ptyMode: false, nohup: false, stdoutTTY: false, stderrTTY: false }, false],
    // nohup sbx cmd &
    [{ ptyMode: false, nohup: true, stdoutTTY: true, stderrTTY: true }, false],
  ]
  for (const [arg, want] of rows) assert.equal(pollsTerminal(arg), want, JSON.stringify(arg))
})

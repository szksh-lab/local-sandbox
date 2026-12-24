import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HangupWatch, passHup } from '../lib/hangup.mjs'

// A clock moved by hand, and a probe answered by hand.
function setup() {
  let now = 0
  let timers = []
  const sent = []
  const logs = []
  const probes = []
  const watch = new HangupWatch({
    probe: () => new Promise((resolve) => probes.push(resolve)),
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
    // Answer the oldest probe still waiting.
    async answer(gone) {
      assert.ok(probes.length > 0, 'no probe is running')
      probes.shift()(gone)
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

test('a probe that returns after stop() is ignored', async () => {
  const s = setup()
  s.watch.check({ retry: true, hup: true })
  s.watch.stop()
  const logs = s.logs.length
  await s.answer(true)
  await s.advance(10000)
  assert.deepEqual(s.sent, [])
  assert.equal(s.logs.length, logs)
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

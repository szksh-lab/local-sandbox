import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TermFilter } from '../lib/term-filter.mjs'
import { SuspendControl, SuspendModes, sequence } from '../lib/suspend-modes.mjs'

const E = '\x1b'

// A stand-in for an output pty's relay: what it is told, in order.
class FakeRelay {
  events = []
  // The result of writeRaw: undefined (written), an Error, or 'never'.
  result
  hold() {
    this.events.push('hold')
  }
  release() {
    this.events.push('release')
  }
  writeRaw(buf) {
    this.events.push(buf.toString('latin1'))
    if (this.result === 'never') return new Promise(() => {})
    return Promise.resolve(this.result)
  }
}

function pty(fd = 1, out = '') {
  const filter = new TermFilter()
  if (out) filter.push(Buffer.from(out, 'latin1'))
  return { fd, filter, relay: new FakeRelay() }
}

test('sequence turns the modes on or off in a fixed order', () => {
  assert.equal(sequence(['cursor', 'wrap'], true), `${E}[?7h${E}[?25h`)
  assert.equal(sequence(['cursor'], false), `${E}[?25l`)
  assert.equal(sequence([], true), '')
})

test('in the foreground, stop turns on what the command left off, and resume turns it off again', async () => {
  const o = pty(1, `${E}[?7l${E}[?25l`)
  const logs = []
  const modes = new SuspendModes({ outPtys: [o], log: (...a) => logs.push(a.join(' ')) })
  await modes.stop({ foreground: true })
  modes.resume({ foreground: true })
  assert.deepEqual(o.relay.events, ['hold', `${E}[?7h${E}[?25h`, `${E}[?7l${E}[?25l`, 'release'])
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(logs, ['output pty of fd 1: auto-wrap, cursor turned on before stopping', 'output pty of fd 1: auto-wrap, cursor turned off again on going on'])
  // Once turned off again, the next stop turns them on again.
  await modes.stop({ foreground: true })
  assert.equal(o.relay.events.at(-1), `${E}[?7h${E}[?25h`)
})

test('stop holds the output before it waits for the foreground check', async () => {
  const o = pty(1, `${E}[?7l`)
  const modes = new SuspendModes({ outPtys: [o] })
  let answer
  const done = modes.stop({ foreground: new Promise((r) => (answer = r)) })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(o.relay.events, ['hold'])
  answer(true)
  await done
  assert.deepEqual(o.relay.events, ['hold', `${E}[?7h`])
})

test('stop writes nothing for modes the command did not leave off, and nothing without output ptys', async () => {
  const o = pty(1, `${E}[?7l${E}[?7h${E}[?25l`)
  const modes = new SuspendModes({ outPtys: [o, { fd: 2 }] })
  await modes.stop({ foreground: true })
  modes.resume({ foreground: true })
  assert.deepEqual(o.relay.events, ['hold', `${E}[?25h`, `${E}[?25l`, 'release'])

  const none = pty(1, 'text')
  const m2 = new SuspendModes({ outPtys: [none] })
  await m2.stop({ foreground: true })
  m2.resume({ foreground: true })
  assert.deepEqual(none.relay.events, ['hold', 'release'])
})

test('each output pty is judged and written on its own', async () => {
  const out = pty(1, `${E}[?7l`)
  const err = pty(2, `${E}[?25l`)
  const modes = new SuspendModes({ outPtys: [out, err] })
  await modes.stop({ foreground: true })
  modes.resume({ foreground: true })
  assert.deepEqual(out.relay.events, ['hold', `${E}[?7h`, `${E}[?7l`, 'release'])
  assert.deepEqual(err.relay.events, ['hold', `${E}[?25h`, `${E}[?25l`, 'release'])
})

test('in the background nothing is written, and what was turned on stays to be turned off on fg', async () => {
  const o = pty(1, `${E}[?25l`)
  const modes = new SuspendModes({ outPtys: [o] })
  // Ctrl-Z, bg, kill -TSTP in the background, fg.
  await modes.stop({ foreground: true })
  modes.resume({ foreground: false })
  await modes.stop({ foreground: false })
  modes.resume({ foreground: true })
  assert.deepEqual(o.relay.events, ['hold', `${E}[?25h`, 'release', 'hold', `${E}[?25l`, 'release'])
})

test('a mode the command set itself after it was turned on is not turned off again', async () => {
  const o = pty(1, `${E}[?7l${E}[?25l`)
  const modes = new SuspendModes({ outPtys: [o] })
  await modes.stop({ foreground: true })
  modes.resume({ foreground: false })
  // In the background the command shows the cursor itself.
  o.filter.push(Buffer.from(`${E}[?25h`))
  await modes.stop({ foreground: false })
  modes.resume({ foreground: true })
  assert.deepEqual(o.relay.events, ['hold', `${E}[?7h${E}[?25h`, 'release', 'hold', `${E}[?7l`, 'release'])

  // Hidden again by the command in the background: stop turns it on again.
  const p = pty(1, `${E}[?25l`)
  const m2 = new SuspendModes({ outPtys: [p] })
  await m2.stop({ foreground: true })
  m2.resume({ foreground: false })
  p.filter.push(Buffer.from(`${E}[?25h${E}[?25l`))
  await m2.stop({ foreground: true })
  assert.deepEqual(p.relay.events, ['hold', `${E}[?25h`, 'release', 'hold', `${E}[?25h`])
})

test('stop waits for the writes at most timeoutMs; a failed write is logged and counts as written', async () => {
  const o = pty(1, `${E}[?7l`)
  o.relay.result = 'never'
  const modes = new SuspendModes({ outPtys: [o], timeoutMs: 50 })
  const t = Date.now()
  await modes.stop({ foreground: true })
  assert.ok(Date.now() - t < 1000)

  const f = pty(1, `${E}[?7l`)
  f.relay.result = new Error('write EIO')
  const logs = []
  const m2 = new SuspendModes({ outPtys: [f], log: (...a) => logs.push(a.join(' ')) })
  await m2.stop({ foreground: true })
  m2.resume({ foreground: true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(f.relay.events, ['hold', `${E}[?7h`, `${E}[?7l`, 'release'])
  assert.match(logs[0], /auto-wrap could not be turned on before stopping: write EIO/)
})

test('the attributes and G0 are reset before stopping and written again as the command left them on fg', async () => {
  const o = pty(1, `${E}[?7l${E}[31m${E}[1m${E}(0`)
  const logs = []
  const modes = new SuspendModes({ outPtys: [o], log: (...a) => logs.push(a.join(' ')) })
  await modes.stop({ foreground: true })
  modes.resume({ foreground: true })
  assert.deepEqual(o.relay.events, ['hold', `${E}[?7h${E}[0m${E}(B`, `${E}[?7l${E}[0m${E}[31m${E}[1m${E}(0`, 'release'])
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(logs, ['output pty of fd 1: auto-wrap, sgr, charset turned on before stopping', 'output pty of fd 1: auto-wrap, sgr, charset turned off again on going on'])

  // Only the attributes, only G0.
  for (const [out, stop, resume] of [
    [`${E}[8m`, `${E}[0m`, `${E}[0m${E}[8m`],
    [`${E}(0`, `${E}(B`, `${E}(0`],
    [`${E}[31m${E}[0m${E}(0${E}(B`, undefined, undefined],
  ]) {
    const p = pty(1, out)
    const m = new SuspendModes({ outPtys: [p] })
    await m.stop({ foreground: true })
    m.resume({ foreground: true })
    assert.deepEqual(p.relay.events, stop === undefined ? ['hold', 'release'] : ['hold', stop, resume, 'release'], JSON.stringify(out))
  }
})

test('the attributes and G0 are reset at each stop in the foreground, and written again from the state then', async () => {
  const o = pty(1, `${E}[31m`)
  const modes = new SuspendModes({ outPtys: [o] })
  await modes.stop({ foreground: true })
  modes.resume({ foreground: false })
  // In the background (bg) the command changes them again, or resets them.
  o.filter.push(Buffer.from(`${E}[1m${E}(0`))
  await modes.stop({ foreground: true })
  modes.resume({ foreground: true })
  assert.deepEqual(o.relay.events, ['hold', `${E}[0m`, 'release', 'hold', `${E}[0m${E}(B`, `${E}[0m${E}[31m${E}[1m${E}(0`, 'release'])

  // Reset by the command since: the defaults are written all the same, in
  // case the outer shell changed them while stopped.
  const p = pty(1, `${E}[31m${E}(0`)
  const m2 = new SuspendModes({ outPtys: [p] })
  await m2.stop({ foreground: true })
  m2.resume({ foreground: false })
  p.filter.push(Buffer.from(`${E}[0m${E}(B`))
  await m2.stop({ foreground: false })
  m2.resume({ foreground: true })
  assert.deepEqual(p.relay.events, ['hold', `${E}[0m${E}(B`, 'release', 'hold', `${E}[0m${E}(B`, 'release'])
})

test('unknown attributes and G0 are written as the defaults on fg, and logged', async () => {
  const o = pty(1, `${E}[31m${E}(0${E}8`)
  const logs = []
  const modes = new SuspendModes({ outPtys: [o], log: (...a) => logs.push(a.join(' ')) })
  await modes.stop({ foreground: true })
  modes.resume({ foreground: true })
  // ESC 8 does not count as ?7 for Ctrl-Z (only restore() at the end).
  assert.deepEqual(o.relay.events, ['hold', `${E}[0m${E}(B`, `${E}[0m${E}(B`, 'release'])
  assert.ok(logs.includes('output pty of fd 1: sgr, charset set to the defaults, not as the command left them: unknown after ESC 8 or too many SGRs'), logs.join('\n'))
})

test('finish releases the output and turns nothing off again', async () => {
  const o = pty(1, `${E}[?7l`)
  const modes = new SuspendModes({ outPtys: [o] })
  await modes.stop({ foreground: true })
  modes.finish()
  assert.deepEqual(o.relay.events, ['hold', `${E}[?7h`, 'release'])
})

// SuspendControl with fake work: `events` tells the order.
function control({ hasOutput = true, foreground = true } = {}) {
  const events = []
  const state = { ended: false, foreground }
  let gate
  const modes = {
    stop: async ({ foreground }) => {
      events.push(`stop:${await foreground}`)
      if (gate) await gate.promise
    },
    resume: ({ foreground: fg }) => events.push(`resume:${fg}`),
    finish: () => events.push('finish'),
  }
  // slowForeground(): the next foreground check waits for answer(v).
  let pendingFg
  const c = new SuspendControl({
    modes,
    hasOutput: () => hasOutput,
    ended: () => state.ended,
    foreground: async () => {
      if (!pendingFg) return state.foreground
      const p = pendingFg
      pendingFg = undefined
      return p
    },
    stopGroup: () => events.push('stopGroup'),
    stopSelf: () => events.push('stopSelf'),
    log: (...a) => events.push(`log:${a.join(' ')}`),
  })
  const hold = () => {
    let resolve
    const promise = new Promise((r) => (resolve = r))
    gate = { promise, resolve }
    return () => {
      gate = undefined
      resolve()
    }
  }
  const slowForeground = () => {
    let resolve
    pendingFg = new Promise((r) => (resolve = r))
    return resolve
  }
  return { c, events, state, hold, slowForeground }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

test('Ctrl-Z prepares, then stops the launcher; fg resumes', async () => {
  const { c, events } = control()
  c.onStop()
  await settle()
  c.continued()
  c.onContinue()
  await settle()
  assert.deepEqual(events, ['stopGroup', 'stop:true', 'stopSelf', 'resume:true'])
})

test('without output ptys or after the command ended, Ctrl-Z stops at once', async () => {
  const a = control({ hasOutput: false })
  a.c.onStop()
  assert.deepEqual(a.events, ['stopGroup', 'stopSelf'])
  const b = control()
  b.state.ended = true
  b.c.onStop()
  assert.deepEqual(b.events, ['stopGroup', 'stopSelf'])
})

test('Ctrl-Z twice, while queued or preparing, stops once', async () => {
  const { c, events, hold } = control()
  const release = hold()
  c.onStop()
  c.onStop()
  await settle()
  c.onStop()
  release()
  await settle()
  assert.deepEqual(events, ['stopGroup', 'stopGroup', 'stop:true', 'stopGroup', 'stopSelf'])
})

test('a continue while the stop prepares (SIGCONT, Ctrl-C) keeps the launcher going', async () => {
  for (const viaContinue of [true, false]) {
    const { c, events, hold } = control()
    const release = hold()
    c.onStop()
    await settle()
    // SIGCONT: killGroup('SIGCONT') then onContinue. Ctrl-C: killGroup only.
    c.continued()
    if (viaContinue) c.onContinue()
    release()
    await settle()
    assert.deepEqual(events, ['stopGroup', 'stop:true', 'resume:true'])
  }
})

test('Ctrl-Z after a continue while the stop prepares stops the launcher, as the command is stopped again', async () => {
  const { c, events, hold } = control()
  const release = hold()
  c.onStop()
  await settle()
  // Ctrl-C (passed on with SIGCONT), then Ctrl-Z again.
  c.continued()
  c.onStop()
  release()
  await settle()
  assert.deepEqual(events, ['stopGroup', 'stop:true', 'stopGroup', 'stopSelf'])
})

test('a continue before the queued stop starts is not lost', async () => {
  const { c, events, slowForeground } = control()
  const answer = slowForeground()
  // fg: a resume waits for the foreground check; Ctrl-Z queues a stop
  // behind it, then Ctrl-C continues the command.
  c.onContinue()
  c.onStop()
  c.continued()
  answer(true)
  await settle()
  assert.deepEqual(events, ['stopGroup', 'resume:true', 'stop:true', 'resume:true'])
})

test('Ctrl-Z during a resume stops after it', async () => {
  const { c, events, slowForeground } = control()
  const answer = slowForeground()
  c.onContinue()
  c.onStop()
  await settle()
  assert.deepEqual(events, ['stopGroup'])
  answer(true)
  await settle()
  assert.deepEqual(events, ['stopGroup', 'resume:true', 'stop:true', 'stopSelf'])
})

test('the command ending while the stop prepares: no stop, and finish writes the output held', async () => {
  const { c, events, state, hold } = control()
  const release = hold()
  c.onStop()
  await settle()
  state.ended = true
  release()
  await c.finish()
  assert.deepEqual(events, ['stopGroup', 'stop:true', 'finish'])
})

test('after the command ended, a continue turns nothing off again', async () => {
  const { c, events, state } = control()
  c.onStop()
  await settle()
  state.ended = true
  c.onContinue()
  await c.finish()
  assert.deepEqual(events, ['stopGroup', 'stop:true', 'stopSelf', 'finish'])
})

test('in the background the resume is told so', async () => {
  const { c, events, state } = control()
  c.onStop()
  await settle()
  state.foreground = false
  c.onContinue()
  await settle()
  assert.deepEqual(events, ['stopGroup', 'stop:true', 'stopSelf', 'resume:false'])
})

test('a failure in the work is logged, and Ctrl-Z works afterwards', async () => {
  const events = []
  let fail = true
  const modes = {
    stop: async () => {
      if (fail) throw new Error('boom')
      events.push('stop')
    },
    resume: () => events.push('resume'),
    finish: () => events.push('finish'),
  }
  const d = new SuspendControl({
    modes,
    hasOutput: () => true,
    ended: () => false,
    foreground: async () => true,
    stopGroup: () => events.push('stopGroup'),
    stopSelf: () => events.push('stopSelf'),
    log: (...a) => events.push(`log:${a[0]}`),
  })
  d.onStop()
  await settle()
  fail = false
  d.onStop()
  await settle()
  await d.finish()
  assert.deepEqual(events, ['stopGroup', 'log:suspend:', 'stopGroup', 'stop', 'stopSelf', 'finish'])
})

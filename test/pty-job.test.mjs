import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import os from 'node:os'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { PtyJob, WATCH_MS, parseEvent, processStopped } from '../lib/pty-job.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// SIGSTOP and SIGTSTP of the platform: 17 and 18 on macOS, 19 and 20 on Linux.
// A stop the launcher cannot undo by itself is told by SIGSTOP (kill -STOP).
const SIGSTOP = os.constants.signals.SIGSTOP
const SIGTSTP = os.constants.signals.SIGTSTP

// A stand-in for the Relay: records suspend, resume and refresh (and the
// options of suspend, apart).
class FakeRelay {
  calls = []
  suspendArgs = []
  suspended = false
  discarding = false
  drainMs = 0
  suspend(opts) {
    this.calls.push('suspend')
    this.suspendArgs.push(opts)
    this.suspended = true
    this.discarding = false
  }
  resume() {
    this.calls.push('resume')
    this.suspended = false
    return true
  }
  refresh() {
    this.calls.push('refresh')
  }
  noteBackground() {
    this.calls.push('noteBackground')
  }
  async drain() {
    this.calls.push('drain')
    await sleep(this.drainMs)
  }
}

// A Relay with the check of late answers (Relay#confirm): the test answers
// the check with answer(), or it ends when aborted.
class LateFakeRelay extends FakeRelay {
  lateReplies = true
  #confirm
  discard() {
    this.calls.push('discard')
    this.discarding = true
    return true
  }
  holdOutput() {
    this.calls.push('hold')
  }
  releaseOutput() {
    this.calls.push('release')
  }
  confirm({ signal }) {
    this.calls.push('confirm')
    return new Promise((resolve) => {
      this.#confirm = resolve
      signal.addEventListener('abort', () => resolve({ result: 'aborted' }))
    })
  }
  answer() {
    this.#confirm({ result: 'answered' })
  }
}

// isStopped(pid): what the check before the launcher stops tells (by default
// that the command is stopped, as pty-session told).
function setup({ foreground = true, drainMs = 0, onStopSelf, late = false, isStopped = async () => true, send: toCommand, traceStops = false } = {}) {
  const relay = late ? new LateFakeRelay() : new FakeRelay()
  relay.drainMs = drainMs
  const state = { foreground }
  const kills = []
  const confirms = []
  const checks = []
  const stopArgs = []
  let stops = 0
  const helper = new EventEmitter()
  helper.pid = 500
  const events = new PassThrough()
  const job = new PtyJob({
    relay,
    isForeground: () => state.foreground,
    kill: (pid, sig) => kills.push([pid, sig]),
    send: toCommand,
    stopSelf: (arg) => {
      stops++
      stopArgs.push(arg)
      // In the relay's calls too, to tell the order.
      if (traceStops) relay.calls.push(`stopSelf:${arg.group ? 'group' : 'self'}`)
      onStopSelf?.(state)
    },
    onConfirm: (r) => confirms.push(r),
    isStopped: (pid) => {
      checks.push(pid)
      return isStopped(pid)
    },
  })
  const closed = job.attach(helper, events)
  const send = (line) => events.write(`${line}\n`)
  return { relay, state, kills, confirms, checks, stops: () => stops, stopArgs, helper, events, job, closed, send }
}

test('parseEvent reads the lines of pty-session', () => {
  assert.deepEqual(parseEvent('pid 123'), { type: 'pid', value: 123 })
  assert.deepEqual(parseEvent('stop 18'), { type: 'stop', value: 18 })
  assert.deepEqual(parseEvent('cont'), { type: 'cont' })
  assert.equal(parseEvent('pid x'), undefined)
  assert.equal(parseEvent('stop'), undefined)
  assert.equal(parseEvent(''), undefined)
})

test('a signal goes to the command group, then SIGCONT', async () => {
  const { kills, job, send, events, closed } = setup()
  send('pid 600')
  await sleep(10)
  assert.equal(job.commandPid, 600)
  job.signal('SIGTERM')
  assert.deepEqual(kills, [
    [-600, 'SIGTERM'],
    [-600, 'SIGCONT'],
  ])
  events.end()
  await closed
})

test('a signal before the pid is sent once the pid is known', async () => {
  const { kills, job, send, events, closed } = setup()
  job.signal('SIGHUP')
  assert.deepEqual(kills, [])
  send('pid 601')
  await sleep(10)
  assert.deepEqual(kills, [
    [-601, 'SIGHUP'],
    [-601, 'SIGCONT'],
  ])
  events.end()
  await closed
})

test('a signal before the pid goes to pty-session if it ended first', async () => {
  const { kills, job, helper, events, closed } = setup()
  job.signal('SIGINT')
  helper.emit('exit', 125, null)
  events.end()
  await closed
  job.end()
  assert.deepEqual(kills, [[-500, 'SIGINT']])
  // After end() the group ids may belong to other groups.
  job.signal('SIGTERM')
  assert.deepEqual(kills, [[-500, 'SIGINT']])
})

test('in the background, reconcile() tells the relay that the launcher is there', async () => {
  const { relay, job, events, closed } = setup({ foreground: false })
  job.reconcile()
  assert.deepEqual(relay.suspendArgs.at(-1), { background: true })
  events.end()
  await closed
  job.end()
})

test('after end(), reconcile() in the background notes it to the relay, and in front does nothing', async () => {
  const { relay, state, job, events, closed } = setup({ foreground: false })
  events.end()
  await closed
  job.end()
  const before = relay.calls.length
  job.reconcile()
  assert.deepEqual(relay.calls.slice(before), ['noteBackground'])
  state.foreground = true
  job.reconcile()
  assert.deepEqual(relay.calls.slice(before), ['noteBackground'])
})

test('no signal goes to the command after end()', async () => {
  const { kills, job, send, events, closed } = setup()
  send('pid 501')
  await sleep(10)
  events.end()
  await closed
  job.end()
  const before = kills.length
  job.signal('SIGHUP')
  assert.equal(kills.length, before)
})

test('when the command stops, the launcher holds the input, drains, stops, and on fg continues the command', async () => {
  const { relay, kills, stops, stopArgs, job, send, events, closed } = setup()
  send('pid 602')
  send('stop 18')
  await sleep(50)
  assert.equal(stops(), 1)
  // The launcher's process group, as vim stops itself.
  assert.deepEqual(stopArgs, [{ group: true }])
  // suspend before drain: keys typed after Ctrl-Z stay for the outer shell.
  assert.deepEqual(relay.calls.slice(0, 2), ['suspend', 'drain'])
  // After stopSelf returns (fg), the input is relayed and the command continues.
  assert.equal(relay.calls.at(-1), 'resume')
  assert.deepEqual(kills.at(-1), [-602, 'SIGCONT'])
  send('cont')
  await sleep(10)
  // A SIGCONT of the launcher with the command running only resumes the relay.
  const n = kills.length
  job.reconcile()
  assert.equal(kills.length, n)
  events.end()
  await closed
})

test('the launcher does not stop if the command continues while draining', async () => {
  const { relay, stops, send, events, closed } = setup({ drainMs: 300 })
  send('pid 603')
  send('stop 18')
  await sleep(10)
  send('cont')
  await sleep(400)
  assert.equal(stops(), 0)
  assert.equal(relay.calls.at(-1), 'resume')
  events.end()
  await closed
})

test('the launcher does not stop if it was stopped and continued while draining', async () => {
  const { relay, kills, stops, job, send, events, closed } = setup({ drainMs: 300 })
  send('pid 604')
  send('stop 18')
  await sleep(10)
  // Ctrl-Z again while draining, then fg: the launcher gets SIGCONT.
  job.reconcile()
  await sleep(400)
  assert.equal(stops(), 0)
  assert.equal(relay.calls.at(-1), 'resume')
  assert.deepEqual(kills.at(-1), [-604, 'SIGCONT'])
  events.end()
  await closed
})

// The command is continued and stopped again while the launcher drains after
// the first stop (from another terminal): the later stop is handled as one
// Ctrl-Z. macOS may not tell the continue (no cont line).
for (const cont of [true, false]) {
  test(`a stop while draining after another stop stops the launcher (${cont ? 'with' : 'without'} the cont line)`, async () => {
    let atStop
    const { relay, kills, stops, send, events, closed } = setup({
      drainMs: 100,
      onStopSelf: () => {
        atStop = { calls: [...relay.calls], kills: kills.length }
      },
    })
    send('pid 608')
    send(`stop ${SIGTSTP}`)
    await sleep(20)
    if (cont) send('cont')
    send(`stop ${SIGTSTP}`)
    await sleep(300)
    assert.equal(stops(), 1)
    // Nothing continued the command or relayed the input before the launcher stopped.
    assert.deepEqual(atStop, { calls: ['suspend', 'drain', 'suspend', 'drain'], kills: 0 })
    // After stopSelf returns (fg), the command continues once.
    assert.deepEqual(kills, [[-608, 'SIGCONT']])
    assert.equal(relay.calls.at(-1), 'resume')
    events.end()
    await closed
  })
}

test('only the last of several stops while draining counts', async () => {
  const { kills, stops, send, events, closed } = setup({ drainMs: 100 })
  send('pid 609')
  send(`stop ${SIGTSTP}`)
  await sleep(20)
  send(`stop ${SIGTSTP}`)
  await sleep(20)
  send(`stop ${SIGTSTP}`)
  await sleep(300)
  assert.equal(stops(), 1)
  assert.deepEqual(kills, [[-609, 'SIGCONT']])
  events.end()
  await closed
})

test('the launcher does not stop if the command continues while draining after a second stop', async () => {
  const { relay, kills, stops, send, events, closed } = setup({ drainMs: 100 })
  send('pid 610')
  send(`stop ${SIGTSTP}`)
  await sleep(20)
  send(`stop ${SIGTSTP}`)
  await sleep(20)
  send('cont')
  await sleep(300)
  assert.equal(stops(), 0)
  // The command runs: the rest of its group is continued once, and the input
  // is relayed again once.
  assert.deepEqual(kills, [[-610, 'SIGCONT']])
  assert.deepEqual(
    relay.calls.filter((c) => c === 'resume'),
    ['resume'],
  )
  events.end()
  await closed
})

test('the launcher does not stop if the command ended while draining', async () => {
  const { stops, job, send, events, closed } = setup({ drainMs: 300 })
  send('pid 605')
  send('stop 18')
  await sleep(10)
  job.end()
  await sleep(400)
  assert.equal(stops(), 0)
  events.end()
  await closed
})

test('the launcher does not stop if pty-session ended while draining, before end()', async () => {
  const { stops, helper, send, events, closed } = setup({ drainMs: 300 })
  send('pid 607')
  send('stop 18')
  await sleep(10)
  helper.emit('exit', 0, null)
  await sleep(400)
  assert.equal(stops(), 0)
  events.end()
  await closed
})

test('Ctrl-C and Ctrl-\\ while the launcher prepares to stop are dropped, and the launcher stops', async () => {
  const sent = []
  const { kills, stops, job, send, events, closed } = setup({ drainMs: 100, onStopSelf: () => sent.push(kills.length) })
  send('pid 610')
  send('stop 18')
  await sleep(20)
  job.signal('SIGINT')
  job.signal('SIGQUIT')
  await sleep(150)
  assert.equal(stops(), 1)
  // Nothing was sent to the command before the launcher stopped, and after fg
  // only SIGCONT.
  assert.equal(sent[0], 0)
  assert.deepEqual(kills, [[-610, 'SIGCONT']])
  events.end()
  await closed
})

test('Ctrl-C is dropped while the launcher prepares to stop after a second stop', async () => {
  const sent = []
  const { kills, stops, job, send, events, closed } = setup({ drainMs: 100, onStopSelf: () => sent.push(kills.length) })
  send('pid 615')
  send(`stop ${SIGTSTP}`)
  await sleep(20)
  send(`stop ${SIGTSTP}`)
  // The drain of the first stop ends (and gives up) while that of the second goes on.
  await sleep(100)
  job.signal('SIGINT')
  await sleep(100)
  assert.equal(stops(), 1)
  assert.equal(sent[0], 0)
  assert.deepEqual(kills, [[-615, 'SIGCONT']])
  events.end()
  await closed
})

test('a signal while the launcher is stopped is passed after it continues', async () => {
  let job
  const { kills, stops, send, events, closed, job: j } = setup({ onStopSelf: () => job.signal('SIGINT') })
  job = j
  send('pid 611')
  send('stop 18')
  await sleep(50)
  assert.equal(stops(), 1)
  assert.deepEqual(kills.slice(0, 2), [
    [-611, 'SIGINT'],
    [-611, 'SIGCONT'],
  ])
  events.end()
  await closed
})

test('SIGTERM while the launcher prepares to stop is passed, and a Ctrl-C after it too', async () => {
  const { kills, stops, job, send, events, closed } = setup({ drainMs: 100 })
  send('pid 612')
  send('stop 18')
  await sleep(20)
  job.signal('SIGTERM')
  assert.deepEqual(kills, [
    [-612, 'SIGTERM'],
    [-612, 'SIGCONT'],
  ])
  // The command runs again: Ctrl-C reaches it at once.
  job.signal('SIGINT')
  assert.deepEqual(kills.slice(2), [
    [-612, 'SIGINT'],
    [-612, 'SIGCONT'],
  ])
  await sleep(150)
  assert.equal(stops(), 0)
  events.end()
  await closed
})

test('a Ctrl-C after the command continued while the launcher prepared to stop is passed', async () => {
  const { kills, stops, job, send, events, closed } = setup({ drainMs: 100 })
  send('pid 613')
  send('stop 18')
  await sleep(20)
  send('cont')
  await sleep(10)
  job.signal('SIGINT')
  assert.deepEqual(kills, [
    [-613, 'SIGINT'],
    [-613, 'SIGCONT'],
  ])
  await sleep(150)
  assert.equal(stops(), 0)
  events.end()
  await closed
})

test('a Ctrl-C after fg is passed', async () => {
  const { kills, stops, job, send, events, closed } = setup()
  send('pid 614')
  send('stop 18')
  await sleep(50)
  assert.equal(stops(), 1)
  const n = kills.length
  job.signal('SIGINT')
  assert.deepEqual(kills.slice(n), [
    [-614, 'SIGINT'],
    [-614, 'SIGCONT'],
  ])
  events.end()
  await closed
})

test('after bg the input stays held until the launcher is in the foreground again', async () => {
  // stopSelf returns in the background (bg).
  const { relay, kills, stops, job, send, events, closed, state } = setup({ onStopSelf: (s) => (s.foreground = false) })
  send('pid 606')
  send('stop 18')
  await sleep(50)
  assert.equal(stops(), 1)
  assert.equal(relay.calls.at(-1), 'suspend')
  // The command goes on in the background.
  assert.deepEqual(kills.at(-1), [-606, 'SIGCONT'])
  send('cont')
  await sleep(10)
  // fg sends no SIGCONT to a running job: the watcher finds the foreground.
  state.foreground = true
  await sleep(WATCH_MS + 100)
  assert.equal(relay.calls.at(-1), 'resume')
  job.end()
  events.end()
  await closed
})

const conts = (kills, pid) => kills.filter(([p, sig]) => p === -pid && sig === 'SIGCONT').length

test('a command stopped by SIGSTOP stays stopped when the launcher cannot stop', async () => {
  // stopSelf returns at once and no SIGCONT comes (an orphaned process group).
  const { relay, kills, stops, send, events, closed } = setup()
  send('pid 610')
  send(`stop ${SIGSTOP}`)
  await sleep(50)
  assert.equal(stops(), 1)
  assert.equal(conts(kills, 610), 0)
  // The input goes on to the pty, to be read once the command continues.
  assert.equal(relay.calls.at(-1), 'resume')
  events.end()
  await closed
})

test('a command stopped by SIGTSTP is continued when the launcher cannot stop', async () => {
  const { relay, kills, stops, send, events, closed } = setup()
  send('pid 611')
  send(`stop ${SIGTSTP}`)
  await sleep(50)
  assert.equal(stops(), 1)
  assert.deepEqual(kills.at(-1), [-611, 'SIGCONT'])
  assert.equal(relay.calls.at(-1), 'resume')
  events.end()
  await closed
})

test('a command stopped by SIGSTOP continues when the launcher stopped and fg continued it', async () => {
  let job
  // The SIGCONT of fg: the launcher's handler runs reconcile() soon after.
  const t = setup({ onStopSelf: () => setImmediate(() => job.reconcile()) })
  job = t.job
  t.send('pid 612')
  t.send(`stop ${SIGSTOP}`)
  await sleep(50)
  assert.equal(t.stops(), 1)
  assert.equal(conts(t.kills, 612), 1)
  assert.equal(t.relay.calls.at(-1), 'resume')
  t.events.end()
  await t.closed
})

test('a command stopped by SIGSTOP continues when the SIGCONT of the launcher comes late', async () => {
  let job
  const t = setup({ onStopSelf: () => setTimeout(() => job.reconcile(), 100) })
  job = t.job
  t.send('pid 613')
  t.send(`stop ${SIGSTOP}`)
  await sleep(50)
  // Taken as "could not stop" at first.
  assert.equal(conts(t.kills, 613), 0)
  await sleep(100)
  assert.equal(conts(t.kills, 613), 1)
  t.events.end()
  await t.closed
})

test('a signal to a command left stopped by SIGSTOP is followed by SIGCONT', async () => {
  const { kills, job, send, events, closed } = setup()
  send('pid 614')
  send(`stop ${SIGSTOP}`)
  await sleep(50)
  assert.equal(conts(kills, 614), 0)
  job.signal('SIGTERM')
  assert.deepEqual(kills.slice(-2), [
    [-614, 'SIGTERM'],
    [-614, 'SIGCONT'],
  ])
  events.end()
  await closed
})

// The command is continued and stopped again right after the launcher tried
// to stop and could not (an orphaned process group): the later stop decides,
// as a stop while draining does. macOS may not tell the continue (no cont line).
const SIGNAL_NAMES = { [SIGSTOP]: 'SIGSTOP', [SIGTSTP]: 'SIGTSTP' }
let restopPid = 620
for (const cont of [true, false]) {
  for (const first of [SIGSTOP, SIGTSTP]) {
    for (const second of [SIGSTOP, SIGTSTP]) {
      const pid = restopPid++
      test(`a stop right after the launcher could not stop decides: ${SIGNAL_NAMES[first]} then ${SIGNAL_NAMES[second]} (${cont ? 'with' : 'without'} the cont line)`, async () => {
        let t
        t = setup({
          onStopSelf: () => {
            if (t.stops() !== 1) return
            if (cont) t.send('cont')
            t.send(`stop ${second}`)
          },
        })
        t.send(`pid ${pid}`)
        t.send(`stop ${first}`)
        await sleep(100)
        // The launcher tries to stop again for the later stop.
        assert.equal(t.stops(), 2)
        // Left stopped for SIGSTOP, continued for SIGTSTP, as for one stop.
        assert.equal(conts(t.kills, pid), second === SIGSTOP ? 0 : 1)
        assert.equal(t.relay.calls.at(-1), 'resume')
        t.events.end()
        await t.closed
      })
    }
  }
}

test('only the last of several stops right after the launcher could not stop counts', async () => {
  let t
  t = setup({
    onStopSelf: () => {
      if (t.stops() !== 1) return
      t.send('cont')
      t.send(`stop ${SIGTSTP}`)
      t.send('cont')
      t.send(`stop ${SIGSTOP}`)
    },
  })
  t.send('pid 630')
  t.send(`stop ${SIGTSTP}`)
  await sleep(100)
  assert.equal(t.stops(), 2)
  assert.equal(conts(t.kills, 630), 0)
  t.events.end()
  await t.closed
})

test('the command runs on if it is only continued right after the launcher could not stop', async () => {
  let t
  t = setup({
    onStopSelf: () => t.send('cont'),
  })
  t.send('pid 631')
  t.send(`stop ${SIGSTOP}`)
  await sleep(100)
  assert.equal(t.stops(), 1)
  assert.equal(conts(t.kills, 631), 0)
  assert.equal(t.relay.calls.at(-1), 'resume')
  t.events.end()
  await t.closed
})

// The launcher stopped, and the command was continued and stopped again
// before fg: fg continues the command, whichever of the SIGCONT of the
// launcher and the lines of pty-session comes first.
for (const sigcontFirst of [false, true]) {
  test(`fg continues a command stopped again while the launcher was stopped (${sigcontFirst ? 'SIGCONT' : 'the lines'} first)`, async () => {
    const pid = sigcontFirst ? 633 : 632
    let t
    t = setup({
      onStopSelf: () => {
        if (t.stops() !== 1) return
        if (sigcontFirst) t.job.reconcile()
        t.send('cont')
        t.send(`stop ${SIGSTOP}`)
        if (!sigcontFirst) setImmediate(() => t.job.reconcile())
      },
    })
    t.send(`pid ${pid}`)
    t.send(`stop ${SIGTSTP}`)
    await sleep(100)
    assert.equal(t.stops(), 1)
    assert.deepEqual(t.kills.at(-1), [-pid, 'SIGCONT'])
    assert.equal(t.relay.calls.at(-1), 'resume')
    t.events.end()
    await t.closed
  })
}

// The launcher stopped, and pty-session told that the command (the leader of
// its group) was continued before fg (kill -CONT of the leader alone): fg
// continues the rest of the group too, once, whichever of the SIGCONT of the
// launcher and the cont line comes first.
let contWhileStoppedPid = 640
for (const sigcontFirst of [false, true]) {
  for (const sig of [SIGTSTP, SIGSTOP]) {
    const pid = contWhileStoppedPid++
    test(`fg continues the group of a command continued while the launcher was stopped (${SIGNAL_NAMES[sig]}, ${sigcontFirst ? 'SIGCONT' : 'the cont line'} first)`, async () => {
      let t
      t = setup({
        onStopSelf: () => {
          if (t.stops() !== 1) return
          if (sigcontFirst) t.job.reconcile()
          t.send('cont')
          if (!sigcontFirst) setImmediate(() => t.job.reconcile())
        },
      })
      t.send(`pid ${pid}`)
      t.send(`stop ${sig}`)
      await sleep(100)
      assert.equal(t.stops(), 1)
      assert.deepEqual(t.kills, [[-pid, 'SIGCONT']])
      assert.equal(t.relay.calls.at(-1), 'resume')
      t.events.end()
      await t.closed
    })
  }
}

test('two continues told while the launcher was stopped: fg continues the group once', async () => {
  let t
  t = setup({
    onStopSelf: () => {
      t.send('cont')
      t.send('cont')
      setImmediate(() => t.job.reconcile())
    },
  })
  t.send('pid 644')
  t.send(`stop ${SIGTSTP}`)
  await sleep(100)
  assert.equal(t.stops(), 1)
  assert.deepEqual(t.kills, [[-644, 'SIGCONT']])
  t.events.end()
  await t.closed
})

test('a signal passed after a continue told while the launcher was stopped: SIGCONT once', async () => {
  let t
  t = setup({
    onStopSelf: () => {
      t.send('cont')
      // kill -INT %1: the signal is handled when the launcher continues.
      setImmediate(() => {
        t.job.signal('SIGINT')
        t.job.reconcile()
      })
    },
  })
  t.send('pid 645')
  t.send(`stop ${SIGTSTP}`)
  await sleep(100)
  assert.deepEqual(t.kills, [
    [-645, 'SIGINT'],
    [-645, 'SIGCONT'],
  ])
  t.events.end()
  await t.closed
})

test('a continue told while the launcher was stopped continues nothing if the command ended before fg', async () => {
  let t
  t = setup({
    onStopSelf: () => {
      t.send('cont')
      setImmediate(() => {
        t.job.end()
        t.job.reconcile()
      })
    },
  })
  t.send('pid 646')
  t.send(`stop ${SIGTSTP}`)
  await sleep(100)
  assert.deepEqual(t.kills, [])
  t.events.end()
  await t.closed
})

test('a continue told right after the launcher could not stop continues nothing, even on a late SIGCONT', async () => {
  let t
  t = setup({
    onStopSelf: () => {
      if (t.stops() === 1) t.send('cont')
    },
  })
  t.send('pid 647')
  t.send(`stop ${SIGTSTP}`)
  await sleep(50)
  t.job.reconcile()
  await sleep(10)
  assert.equal(t.stops(), 1)
  assert.equal(conts(t.kills, 647), 0)
  t.events.end()
  await t.closed
})

test('a continue told while preparing a stop right after the launcher could not stop continues the group', async () => {
  // The cont after the newer stop belongs to it (while draining), not to the
  // stop the launcher could not make.
  let t
  t = setup({
    drainMs: 50,
    onStopSelf: () => {
      if (t.stops() !== 1) return
      t.send('cont')
      t.send(`stop ${SIGSTOP}`)
      t.send('cont')
    },
  })
  t.send('pid 648')
  t.send(`stop ${SIGTSTP}`)
  await sleep(200)
  assert.equal(t.stops(), 1)
  assert.equal(conts(t.kills, 648), 1)
  assert.equal(t.relay.calls.at(-1), 'resume')
  t.events.end()
  await t.closed
})

test('on SIGCONT the relay sets the terminal again, then the input follows the foreground', async () => {
  const { relay, state, job, events, closed } = setup()
  job.continued()
  assert.deepEqual(relay.calls, ['refresh', 'resume'])
  // bg: refresh does nothing there (the relay checks), and the input is held.
  state.foreground = false
  job.continued()
  assert.deepEqual(relay.calls.slice(2), ['refresh', 'suspend'])
  job.end()
  events.end()
  await closed
})

test('no refresh after end()', async () => {
  const { relay, job, events, closed } = setup()
  job.end()
  job.continued()
  assert.equal(relay.calls.includes('refresh'), false)
  events.end()
  await closed
})

test('SIGTSTP from outside sets the terminal back, stops the launcher only, then the input follows the foreground', async () => {
  const { relay, stopArgs, job, events, closed } = setup({ traceStops: true })
  job.stopFromOutside()
  assert.deepEqual(stopArgs, [{ group: false }])
  assert.deepEqual(relay.calls, ['suspend', 'stopSelf:self', 'resume'])
  events.end()
  await closed
})

test('SIGTSTP from outside in the background: the input stays held', async () => {
  const { relay, state, job, events, closed } = setup({ foreground: false, traceStops: true })
  job.stopFromOutside()
  assert.deepEqual(relay.calls, ['suspend', 'stopSelf:self', 'suspend'])
  // Returned in the foreground (fg sends SIGCONT too: continued() follows).
  state.foreground = true
  job.continued()
  assert.deepEqual(relay.calls.slice(3), ['refresh', 'resume'])
  job.end()
  events.end()
  await closed
})

test('SIGTSTP from outside returning in the background (bg) holds the input', async () => {
  const { relay, job, events, closed } = setup({ onStopSelf: (s) => (s.foreground = false), traceStops: true })
  job.stopFromOutside()
  assert.deepEqual(relay.calls, ['suspend', 'stopSelf:self', 'suspend'])
  job.end()
  events.end()
  await closed
})

test('SIGTSTP from outside while the input is dropped or after end() leaves the terminal alone', async () => {
  const a = setup({ late: true, traceStops: true })
  a.relay.discard()
  a.job.stopFromOutside()
  assert.deepEqual(a.relay.calls, ['discard', 'stopSelf:self', 'resume', 'release'])
  a.events.end()
  await a.closed
  const b = setup({ traceStops: true })
  b.job.end()
  b.job.stopFromOutside()
  assert.deepEqual(b.relay.calls, ['stopSelf:self'])
  assert.deepEqual(b.stopArgs, [{ group: false }])
  b.events.end()
  await b.closed
})

test('SIGTSTP from outside does not continue a command left stopped by SIGSTOP when the launcher cannot stop', async () => {
  // stopSelf returns at once and no SIGCONT comes (an orphaned process group).
  const { relay, kills, job, send, events, closed } = setup({ traceStops: true })
  send('pid 620')
  send(`stop ${SIGSTOP}`)
  await sleep(50)
  assert.equal(conts(kills, 620), 0)
  const n = relay.calls.length
  job.stopFromOutside()
  assert.deepEqual(relay.calls.slice(n), ['suspend', 'stopSelf:self', 'resume'])
  assert.equal(conts(kills, 620), 0)
  events.end()
  await closed
})

test('SIGTSTP from outside while preparing to stop: on fg the command continues', async () => {
  let job
  // The launcher stops by the SIGTSTP from outside, and fg's SIGCONT comes.
  const t = setup({
    drainMs: 100,
    traceStops: true,
    onStopSelf: () => {
      if (t.stopArgs.at(-1).group === false) setImmediate(() => job.continued())
    },
  })
  job = t.job
  t.send('pid 621')
  t.send(`stop ${SIGSTOP}`)
  await sleep(20)
  // Draining: the relay was suspended by the stop of the command.
  job.stopFromOutside()
  await sleep(200)
  // The launcher stopped only by the SIGTSTP from outside, and the command continues.
  assert.deepEqual(t.stopArgs, [{ group: false }])
  assert.deepEqual(t.kills.at(-1), [-621, 'SIGCONT'])
  assert.equal(t.relay.calls.at(-1), 'resume')
  t.events.end()
  await t.closed
})

test('SIGTSTP from outside while preparing to stop in an orphaned process group: a command stopped by SIGSTOP stays stopped', async () => {
  const { relay, kills, stopArgs, job, send, events, closed } = setup({ drainMs: 100, traceStops: true })
  send('pid 622')
  send(`stop ${SIGSTOP}`)
  await sleep(20)
  job.stopFromOutside()
  // Preparing: the stop is left to it (no reconcile here).
  assert.equal(relay.calls.at(-1), 'stopSelf:self')
  await sleep(200)
  // The preparation goes on as before: the launcher tries to stop, cannot,
  // and leaves the command stopped.
  assert.deepEqual(stopArgs, [{ group: false }, { group: true }])
  assert.equal(conts(kills, 622), 0)
  events.end()
  await closed
})

test('killAll ends the command group and the pty-session group', async () => {
  const { kills, job, send, events, closed } = setup()
  send('pid 607')
  await sleep(10)
  job.killAll()
  assert.deepEqual(kills, [
    [-607, 'SIGKILL'],
    [-500, 'SIGKILL'],
  ])
  events.end()
  await closed
})

// Linux: the command is in a PID namespace, and inner-session signals it.
test('with send, signals are sent to it once the command started, and no pid is taken', async () => {
  const sent = []
  const { kills, job, send, events, closed } = setup({ send: (sig) => sent.push(sig) })
  job.signal('SIGTERM')
  send('pid 1')
  await sleep(10)
  assert.equal(job.started, false)
  assert.deepEqual(sent, [])
  send('started')
  await sleep(10)
  assert.equal(job.started, true)
  assert.deepEqual(sent, ['SIGTERM', 'SIGCONT'])
  assert.deepEqual(kills, [])
  events.end()
  await closed
})

test('with the check, the launcher drops the input, drains, holds the output, checks, then holds the input and stops', async () => {
  const { relay, confirms, stops, send, events, closed } = setup({ late: true })
  send('pid 610')
  send('stop 18')
  await sleep(30)
  assert.deepEqual(relay.calls, ['discard', 'drain', 'hold', 'confirm'])
  assert.equal(stops(), 0)
  relay.answer()
  await sleep(30)
  assert.deepEqual(confirms, [{ result: 'answered' }])
  assert.equal(stops(), 1)
  // suspend after the check, then stop; on fg the input and the output are back.
  assert.deepEqual(relay.calls.slice(4), ['suspend', 'resume', 'release'])
  events.end()
  await closed
})

test('the check is aborted and the launcher does not stop when a signal continues the command', async () => {
  const { relay, kills, stops, job, send, events, closed } = setup({ late: true })
  send('pid 611')
  send('stop 18')
  await sleep(30)
  assert.equal(relay.calls.at(-1), 'confirm')
  // The check is part of preparing to stop: SIGINT is dropped (#83).
  job.signal('SIGINT')
  assert.deepEqual(kills, [])
  assert.equal(relay.calls.at(-1), 'confirm')
  job.signal('SIGTERM')
  await sleep(30)
  assert.equal(stops(), 0)
  assert.deepEqual(kills, [
    [-611, 'SIGTERM'],
    [-611, 'SIGCONT'],
  ])
  // Back to relaying the input and the output.
  assert.deepEqual(relay.calls.slice(-2), ['resume', 'release'])
  events.end()
  await closed
})

test('without send, started is not believed', async () => {
  const { job, send, events, closed } = setup()
  send('started')
  await sleep(10)
  assert.equal(job.started, false)
  events.end()
  await closed
})

test('the launcher does not stop when the command ends during the check, and the held output is released', async () => {
  const { relay, stops, job, send, events, closed } = setup({ late: true })
  send('pid 612')
  send('stop 9')
  await sleep(30)
  assert.equal(relay.calls.at(-1), 'confirm')
  job.end()
  await sleep(30)
  assert.equal(stops(), 0)
  assert.ok(relay.calls.includes('release'))
  assert.ok(!relay.calls.includes('suspend'))
  events.end()
  await closed
})

// macOS's waitpid may not tell a continue (kill -CONT from another terminal)
// while the launcher drains: the check before it stops finds it.
test('the launcher does not stop if the command is found running before it stops', async () => {
  const { relay, kills, checks, stops, send, events, closed } = setup({ isStopped: async () => false })
  send('pid 620')
  send(`stop ${SIGTSTP}`)
  await sleep(50)
  assert.deepEqual(checks, [620])
  assert.equal(stops(), 0)
  assert.equal(relay.calls.at(-1), 'resume')
  // The rest of the group continues too, as on fg.
  assert.deepEqual(kills, [[-620, 'SIGCONT']])
  events.end()
  await closed
})

test('after bg the input stays held if the command is found running before the launcher stops', async () => {
  const { relay, kills, stops, job, send, events, closed } = setup({ foreground: false, isStopped: async () => false })
  send('pid 621')
  send(`stop ${SIGTSTP}`)
  await sleep(50)
  assert.equal(stops(), 0)
  assert.equal(relay.calls.at(-1), 'suspend')
  assert.deepEqual(kills, [[-621, 'SIGCONT']])
  job.end()
  events.end()
  await closed
})

test('the launcher stops if the check cannot tell whether the command is stopped', async () => {
  const { kills, checks, stops, send, events, closed } = setup({ isStopped: async () => undefined })
  send('pid 622')
  send(`stop ${SIGTSTP}`)
  await sleep(50)
  assert.deepEqual(checks, [622])
  assert.equal(stops(), 1)
  // fg continues the command, as before.
  assert.deepEqual(kills, [[-622, 'SIGCONT']])
  events.end()
  await closed
})

test('the command is not checked if its continue was told while draining', async () => {
  const { checks, stops, send, events, closed } = setup({ drainMs: 100 })
  send('pid 623')
  send(`stop ${SIGTSTP}`)
  await sleep(20)
  send('cont')
  await sleep(200)
  assert.deepEqual(checks, [])
  assert.equal(stops(), 0)
  events.end()
  await closed
})

// What happens while the check runs decides as it would while draining: the
// result of the check is not used.
test('a continue told while checking: the launcher does not stop', async () => {
  let t
  t = setup({
    isStopped: async () => {
      t.send('cont')
      await sleep(50)
      return true
    },
  })
  t.send('pid 624')
  t.send(`stop ${SIGTSTP}`)
  await sleep(150)
  assert.equal(t.stops(), 0)
  assert.equal(t.relay.calls.at(-1), 'resume')
  // The command runs: the rest of its group is continued, as fg would.
  assert.deepEqual(t.kills, [[-624, 'SIGCONT']])
  t.events.end()
  await t.closed
})

// A continue told while preparing to stop may be of the leader alone (kill
// -CONT <pid> after Ctrl-Z stopped the group): the rest of the group is
// continued once the launcher decides not to stop.
test('a continue told while draining continues the group of the command', async () => {
  const { relay, kills, stops, send, events, closed } = setup({ drainMs: 100 })
  send('pid 632')
  send(`stop ${SIGTSTP}`)
  await sleep(20)
  send('cont')
  await sleep(20)
  // Not yet: the drain decides.
  assert.deepEqual(kills, [])
  await sleep(150)
  assert.equal(stops(), 0)
  assert.deepEqual(kills, [[-632, 'SIGCONT']])
  assert.equal(relay.calls.at(-1), 'resume')
  events.end()
  await closed
})

test('a continue told during the check of the terminal continues the group of the command', async () => {
  const { relay, kills, stops, send, events, closed } = setup({ late: true })
  send('pid 633')
  send(`stop ${SIGTSTP}`)
  await sleep(30)
  assert.equal(relay.calls.at(-1), 'confirm')
  send('cont')
  await sleep(30)
  assert.equal(stops(), 0)
  assert.deepEqual(kills, [[-633, 'SIGCONT']])
  assert.deepEqual(relay.calls.slice(-2), ['resume', 'release'])
  events.end()
  await closed
})

test('two continues told while preparing to stop continue the group once', async () => {
  const { kills, stops, send, events, closed } = setup({ drainMs: 100 })
  send('pid 634')
  send(`stop ${SIGTSTP}`)
  await sleep(20)
  send('cont')
  send('cont')
  await sleep(150)
  assert.equal(stops(), 0)
  assert.deepEqual(kills, [[-634, 'SIGCONT']])
  events.end()
  await closed
})

test('a signal after a continue told while preparing to stop: SIGCONT once', async () => {
  const { kills, stops, job, send, events, closed } = setup({ drainMs: 100 })
  send('pid 635')
  send(`stop ${SIGTSTP}`)
  await sleep(20)
  send('cont')
  await sleep(10)
  job.signal('SIGINT')
  await sleep(150)
  assert.equal(stops(), 0)
  // The signal continued the group already.
  assert.deepEqual(kills, [
    [-635, 'SIGINT'],
    [-635, 'SIGCONT'],
  ])
  events.end()
  await closed
})

test('a continue told after the command ended continues nothing', async () => {
  const { kills, stops, job, send, events, closed } = setup({ drainMs: 100 })
  send('pid 636')
  send(`stop ${SIGTSTP}`)
  await sleep(20)
  job.end()
  send('cont')
  await sleep(150)
  assert.equal(stops(), 0)
  assert.deepEqual(kills, [])
  events.end()
  await closed
})

test('a stop told while checking: the later stop decides', async () => {
  let t
  let n = 0
  t = setup({
    drainMs: 20,
    isStopped: async () => {
      n++
      if (n === 1) {
        t.send(`stop ${SIGTSTP}`)
        await sleep(50)
        // Running at the first check: not used, the later stop decides.
        return false
      }
      return true
    },
  })
  t.send('pid 625')
  t.send(`stop ${SIGTSTP}`)
  await sleep(200)
  assert.equal(n, 2)
  assert.equal(t.stops(), 1)
  assert.deepEqual(t.kills, [[-625, 'SIGCONT']])
  t.events.end()
  await t.closed
})

test('the command ended while checking: the launcher does not stop', async () => {
  let t
  t = setup({
    isStopped: async () => {
      t.job.end()
      return false
    },
  })
  t.send('pid 626')
  t.send(`stop ${SIGTSTP}`)
  await sleep(50)
  assert.equal(t.stops(), 0)
  assert.deepEqual(t.kills, [])
  t.events.end()
  await t.closed
})

test('with the check of late answers, the command is checked after it, right before the launcher stops', async () => {
  let t
  t = setup({
    late: true,
    isStopped: async () => {
      // Still raw, dropping the keys, while the command is checked.
      assert.ok(!t.relay.calls.includes('suspend'))
      return false
    },
  })
  const { relay, kills, checks, stops, send, events, closed } = t
  send('pid 628')
  send(`stop ${SIGTSTP}`)
  await sleep(30)
  // Not checked while the terminal is asked.
  assert.deepEqual(checks, [])
  relay.answer()
  await sleep(30)
  assert.deepEqual(checks, [628])
  assert.equal(stops(), 0)
  // The input and the output held for the check are back, and the group continues.
  assert.deepEqual(relay.calls.slice(4), ['resume', 'release'])
  assert.deepEqual(kills, [[-628, 'SIGCONT']])
  events.end()
  await closed
})

test('with the check of late answers, the terminal leaves raw mode after the command is checked', async () => {
  let t
  let rawAtCheck
  t = setup({
    late: true,
    isStopped: async () => {
      rawAtCheck = !t.relay.calls.includes('suspend')
      return true
    },
  })
  t.send('pid 629')
  t.send(`stop ${SIGTSTP}`)
  await sleep(30)
  t.relay.answer()
  await sleep(30)
  assert.equal(rawAtCheck, true)
  assert.equal(t.stops(), 1)
  assert.deepEqual(t.relay.calls.slice(4), ['suspend', 'resume', 'release'])
  t.events.end()
  await t.closed
})

test('a Ctrl-C while checking is dropped, and the launcher stops', async () => {
  let t
  t = setup({
    isStopped: async () => {
      t.job.signal('SIGINT')
      return true
    },
  })
  t.send('pid 627')
  t.send(`stop ${SIGTSTP}`)
  await sleep(50)
  assert.equal(t.stops(), 1)
  // Not passed: only the SIGCONT of fg after the launcher stopped.
  assert.deepEqual(t.kills, [[-627, 'SIGCONT']])
  t.events.end()
  await t.closed
})

test('processStopped tells the state of a process by ps', async () => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' })
  await once(child, 'spawn')
  try {
    process.kill(child.pid, 'SIGSTOP')
    assert.equal(await processStopped(child.pid), true)
    process.kill(child.pid, 'SIGCONT')
    assert.equal(await processStopped(child.pid), false)
  } finally {
    child.kill('SIGKILL')
  }
  await once(child, 'exit')
  // Gone (a zombie no more): ps prints nothing.
  assert.equal(await processStopped(child.pid), undefined)
})

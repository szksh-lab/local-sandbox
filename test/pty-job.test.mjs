import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { PtyJob, WATCH_MS, parseEvent } from '../lib/pty-job.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A stand-in for the Relay: records suspend and resume.
class FakeRelay {
  calls = []
  suspended = false
  drainMs = 0
  suspend() {
    this.calls.push('suspend')
    this.suspended = true
  }
  resume() {
    this.calls.push('resume')
    this.suspended = false
    return true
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

function setup({ foreground = true, drainMs = 0, onStopSelf, late = false } = {}) {
  const relay = late ? new LateFakeRelay() : new FakeRelay()
  relay.drainMs = drainMs
  const state = { foreground }
  const kills = []
  const confirms = []
  let stops = 0
  const helper = new EventEmitter()
  helper.pid = 500
  const events = new PassThrough()
  const job = new PtyJob({
    relay,
    isForeground: () => state.foreground,
    kill: (pid, sig) => kills.push([pid, sig]),
    stopSelf: () => {
      stops++
      onStopSelf?.(state)
    },
    onConfirm: (r) => confirms.push(r),
  })
  const closed = job.attach(helper, events)
  const send = (line) => events.write(`${line}\n`)
  return { relay, state, kills, confirms, stops: () => stops, helper, events, job, closed, send }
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
  const { relay, kills, stops, job, send, events, closed } = setup()
  send('pid 602')
  send('stop 18')
  await sleep(50)
  assert.equal(stops(), 1)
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
  job.signal('SIGINT')
  await sleep(30)
  assert.equal(stops(), 0)
  assert.deepEqual(kills, [
    [-611, 'SIGINT'],
    [-611, 'SIGCONT'],
  ])
  // Back to relaying the input and the output.
  assert.deepEqual(relay.calls.slice(-2), ['resume', 'release'])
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

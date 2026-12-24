import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import tty from 'node:tty'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadNative, openPty } from '../lib/pty.mjs'
import { makeTmpdir } from './tmpdir.mjs'

const srcDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const hasClang = process.platform === 'darwin' && spawnSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore' }).status === 0
const skip = !hasClang && 'needs macOS and the Command Line Tools'

let helper
function compiled() {
  if (helper === undefined) {
    helper = path.join(makeTmpdir('pty-session-test-'), 'pty-session')
    const r = spawnSync('/usr/bin/clang', ['-O2', '-Wall', '-Werror', '-o', helper, path.join(srcDir, 'lib/pty-session.c')], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  return helper
}

// Runs `bash -c script` under pty-session on a new pty, as the launcher does.
// Returns the events (lines of fd 3), the output of the pty, and the exit code.
function run(script, { onEvent = () => {} } = {}) {
  const native = loadNative(srcDir)
  const pty = openPty(native, { cols: 80, rows: 24 })
  const child = spawn(compiled(), ['/bin/bash', '-c', script], { stdio: [pty.slave, pty.slave, pty.slave, 'pipe'], detached: true })
  fs.closeSync(pty.slave)
  const master = new tty.ReadStream(pty.master, { allowHalfOpen: true })
  let output = ''
  master.on('data', (d) => (output += d))
  master.on('error', () => {})
  const events = []
  const lines = new Promise((resolve) => {
    const rl = createInterface({ input: child.stdio[3] })
    rl.on('line', (line) => {
      events.push(line)
      onEvent(line, child)
    })
    rl.on('close', resolve)
  })
  const done = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  return {
    result: (async () => {
      const exit = await done
      await lines
      await new Promise((resolve) => setTimeout(resolve, 100))
      master.destroy()
      return { ...exit, events, output }
    })(),
  }
}

test('pty-session passes the exit code of the program', { skip }, async () => {
  const { result } = run('exit 3')
  const r = await result
  assert.equal(r.code, 3)
  assert.match(r.events[0], /^pid [0-9]+$/)
})

test('pty-session ends with 128 + the signal that ended the program', { skip }, async () => {
  const { result } = run('kill -TERM $$')
  const r = await result
  assert.equal(r.code, 128 + 15)
  assert.equal(r.signal, null)
})

test('the program leads the foreground group of the pty, and fd 3 is closed in it', { skip }, async () => {
  const { result } = run('echo "pid=$$ $(ps -o pgid=,tpgid= -p $$)"; [ -e /dev/fd/3 ] && echo fd3-open || echo fd3-closed')
  const r = await result
  assert.equal(r.code, 0)
  const pid = Number(/^pid ([0-9]+)$/.exec(r.events[0])[1])
  const m = /pid=([0-9]+)\s+([0-9]+)\s+([0-9]+)/.exec(r.output)
  assert.ok(m, r.output)
  assert.deepEqual([Number(m[1]), Number(m[2]), Number(m[3])], [pid, pid, pid])
  assert.match(r.output, /fd3-closed/)
})

test('SIGTSTP to the group stops the program (its group is not orphaned), and SIGCONT continues it', { skip }, async () => {
  let pid
  const { result } = run('sleep 0.5; echo after', {
    onEvent: (line) => {
      const ev = /^(pid|stop) ([0-9]+)$/.exec(line)
      if (ev?.[1] === 'pid') {
        pid = Number(ev[2])
        // Ctrl-Z sends SIGTSTP to the foreground group. The kernel drops it
        // for an orphaned group, as the command's was without pty-session.
        setTimeout(() => process.kill(-pid, 'SIGTSTP'), 100)
      }
      if (ev?.[1] === 'stop') setTimeout(() => process.kill(-pid, 'SIGCONT'), 300)
    },
  })
  const r = await result
  assert.equal(r.code, 0)
  // cont may not come: macOS does not wake a waiting parent on a continue.
  assert.equal(r.events[1], 'stop 18')
  assert.match(r.output, /after/)
})

test('pty-session fails without a terminal to take', { skip }, async () => {
  const child = spawn(compiled(), ['/usr/bin/true'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'], detached: true })
  let err = ''
  child.stderr.on('data', (d) => (err += d))
  const code = await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(code, 125)
  assert.match(err, /controlling terminal/)
})

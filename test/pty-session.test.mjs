import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadNative, nativePath, openPty } from '../lib/pty.mjs'
import { makeTmpdir } from './tmpdir.mjs'

const srcDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const hasClang = process.platform === 'darwin' && spawnSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore' }).status === 0
const skip = !hasClang && 'needs macOS and the Command Line Tools'

const helpers = new Map()
// `defines`: e.g. ['-DPTY_SESSION_TEST_DELAY_US=300000'].
function compiled(defines = []) {
  const key = defines.join(' ')
  if (!helpers.has(key)) {
    const file = path.join(makeTmpdir('pty-session-test-'), 'pty-session')
    const r = spawnSync('/usr/bin/clang', ['-O2', '-Wall', '-Werror', ...defines, '-o', file, path.join(srcDir, 'lib/pty-session.c')], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    helpers.set(key, file)
  }
  return helpers.get(key)
}

// Runs `bash -c script` under pty-session on a new pty, as the launcher does.
// Returns the events (lines of fd 4), the output of the pty, and the exit code.
// fd 3 stands for the socket to the cleanup process.
function run(script, { onEvent = () => {}, defines = [] } = {}) {
  const native = loadNative(nativePath(srcDir))
  const pty = openPty(native, { cols: 80, rows: 24 })
  const child = spawn(compiled(defines), ['/bin/bash', '-c', script], { stdio: [pty.slave, pty.slave, pty.slave, 'pipe', 'pipe'], detached: true })
  fs.closeSync(pty.slave)
  // fs.read: Bun's tty.ReadStream closes itself on the first EAGAIN.
  let output = ''
  let closed = false
  const buf = Buffer.alloc(4096)
  const read = () => {
    if (closed) return
    fs.read(pty.master, buf, 0, buf.length, null, (err, n) => {
      if (closed) return
      if (err?.code === 'EAGAIN') return setTimeout(read, 5)
      if (err || n === 0) return
      output += buf.subarray(0, n).toString()
      read()
    })
  }
  read()
  // When the other end of fd 3 (the cleanup socket) closes.
  const reaperEnd = new Promise((resolve) => {
    child.stdio[3].on('data', () => {})
    child.stdio[3].on('close', () => resolve(Date.now()))
  })
  const events = []
  const lines = new Promise((resolve) => {
    const rl = createInterface({ input: child.stdio[4] })
    rl.on('line', (line) => {
      events.push(line)
      onEvent(line, child)
    })
    rl.on('close', resolve)
  })
  const done = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, exitAt: Date.now() })))
  return {
    result: (async () => {
      const exit = await done
      await lines
      const reaperClosedAt = await reaperEnd
      await new Promise((resolve) => setTimeout(resolve, 100))
      closed = true
      try {
        fs.closeSync(pty.master)
      } catch {}
      return { ...exit, reaperClosedAt, events, output }
    })(),
  }
}

test('pty-session passes the exit code of the program', { skip }, async () => {
  const { result } = run('exit 3')
  const r = await result
  assert.equal(r.code, 3)
  assert.match(r.events[0], /^pid [0-9]+$/)
})

test('pty-session passes the exit code of a program that ended before the parent set its group', { skip }, async () => {
  const { result } = run('exit 4', { defines: ['-DPTY_SESSION_TEST_DELAY_US=300000'] })
  const r = await result
  assert.equal(r.code, 4)
  assert.match(r.events[0], /^pid [0-9]+$/)
})

test('pty-session ends with 128 + the signal that ended the program', { skip }, async () => {
  const { result } = run('kill -TERM $$')
  const r = await result
  assert.equal(r.code, 128 + 15)
  assert.equal(r.signal, null)
})

test('the program leads the foreground group of the pty, gets fd 3 but not fd 4', { skip }, async () => {
  const { result } = run('echo "pid=$$ $(ps -o pgid=,tpgid= -p $$)"; { : >&3; } 2>/dev/null && echo fd3-open; { : >&4; } 2>/dev/null || echo fd4-closed')
  const r = await result
  assert.equal(r.code, 0)
  const pid = Number(/^pid ([0-9]+)$/.exec(r.events[0])[1])
  const m = /pid=([0-9]+)\s+([0-9]+)\s+([0-9]+)/.exec(r.output)
  assert.ok(m, r.output)
  assert.deepEqual([Number(m[1]), Number(m[2]), Number(m[3])], [pid, pid, pid])
  assert.match(r.output, /fd3-open/)
  assert.match(r.output, /fd4-closed/)
})

test("pty-session closes its copy of fd 3: it closes when the program's does", { skip }, async () => {
  const { result } = run('exec 3>&-; sleep 1')
  const r = await result
  assert.equal(r.code, 0)
  // Before the helper ends (with the program, a second later).
  assert.ok(r.exitAt - r.reaperClosedAt > 500, `fd 3 closed ${r.exitAt - r.reaperClosedAt} ms before the exit`)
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
  const child = spawn(compiled(), ['/usr/bin/true'], { stdio: ['ignore', 'ignore', 'pipe', 'ignore', 'pipe'], detached: true })
  let err = ''
  child.stderr.on('data', (d) => (err += d))
  // close, not exit: exit may come before stderr is read to the end.
  const code = await new Promise((resolve) => child.on('close', resolve))
  assert.equal(code, 125)
  assert.match(err, /controlling terminal/)
})

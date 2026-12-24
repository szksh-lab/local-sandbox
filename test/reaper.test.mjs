import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Reaper, replyOf, warningOf } from '../lib/reaper.mjs'

const lib = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib')

test('replyOf', () => {
  assert.deepEqual(replyOf([]), { state: 'pending' })
  assert.deepEqual(replyOf(['refused']), { state: 'refused' })
  assert.deepEqual(replyOf(['ready 42']), { state: 'pending', pid: 42 })
  assert.deepEqual(replyOf(['ready 42', 'done 2']), { state: 'done', pid: 42 })
  assert.deepEqual(replyOf(['ready 42', 'failed 600']), { state: 'failed', pid: 42 })
  assert.deepEqual(replyOf(['ready 42', 'ready 1']), { state: 'unexpected', pid: 42 })
  assert.deepEqual(replyOf(['hello']), { state: 'unexpected' })
  assert.deepEqual(replyOf(['ready -1']), { state: 'unexpected' })
})

test('warningOf', () => {
  assert.equal(warningOf({ state: 'done', pid: 1 }, {}), undefined)
  for (const [reply, opts, re] of [
    [{ state: 'refused' }, { closed: true }, /could not confirm/],
    [{ state: 'failed', pid: 1 }, {}, /within 3 seconds/],
    [{ state: 'unexpected' }, {}, /unexpected answer/],
    [{ state: 'pending' }, { closed: true }, /could not start, or ended before the command/],
    [{ state: 'pending', pid: 1 }, { closed: true }, /ended before it answered/],
    [{ state: 'pending', pid: 1 }, { timeoutMs: 5000 }, /did not answer within 5 seconds/],
  ]) {
    const w = warningOf(reply, opts)
    assert.match(w, /^sandbox: warning: the processes left in the sandbox may still run: /)
    assert.match(w, re)
    assert.match(w, /\(list them with sbx-ps\)$/)
  }
})

class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.written = []
  }
  setEncoding() {}
  write(s) {
    this.written.push(s)
  }
  destroy() {}
}

const fakeReaper = (opts = {}) => {
  const socket = new FakeSocket()
  const killed = []
  const reaper = new Reaper(socket, { kill: (pid, sig) => killed.push([pid, sig]), timeoutMs: 200, ...opts })
  return { socket, killed, reaper }
}

test('Reaper: done, with SIGCONT to the pid of the first ready', async () => {
  const { socket, killed, reaper } = fakeReaper()
  socket.emit('data', 'ready 42\n')
  const p = reaper.reap()
  assert.deepEqual(socket.written, ['kill\n'])
  assert.deepEqual(killed, [[42, 'SIGCONT']])
  socket.emit('data', 'ready 7\ndone 2\n')
  // The later ready is not believed: the answer is unexpected, and no SIGCONT goes to 7.
  assert.match(await p, /unexpected answer/)
  assert.deepEqual(killed, [[42, 'SIGCONT']])
})

test('Reaper: done', async () => {
  const { socket, reaper } = fakeReaper()
  socket.emit('data', 'ready 42\n')
  const p = reaper.reap()
  socket.emit('data', 'done 1\n')
  assert.equal(await p, undefined)
  // A second call returns the first result without writing again.
  assert.equal(await reaper.reap(), undefined)
  assert.deepEqual(socket.written, ['kill\n'])
})

test('Reaper: kill is written before ready, SIGCONT once ready comes', async () => {
  const { socket, killed, reaper } = fakeReaper()
  const p = reaper.reap()
  assert.deepEqual(socket.written, ['kill\n'])
  assert.deepEqual(killed, [])
  socket.emit('data', 'rea')
  socket.emit('data', 'dy 9\n')
  assert.deepEqual(killed, [[9, 'SIGCONT']])
  socket.emit('data', 'done 1\n')
  assert.equal(await p, undefined)
})

test('Reaper: refused before the command started', async () => {
  const { socket, killed, reaper } = fakeReaper()
  socket.emit('data', 'refused\n')
  socket.emit('close')
  assert.match(await reaper.reap(), /could not confirm/)
  assert.deepEqual(socket.written, [])
  assert.deepEqual(killed, [])
})

test('Reaper: closed before ready', async () => {
  const { socket, reaper } = fakeReaper()
  socket.emit('close')
  assert.match(await reaper.reap(), /could not start/)
})

test('Reaper: closed after ready, no SIGCONT after close', async () => {
  const { socket, killed, reaper } = fakeReaper()
  socket.emit('data', 'ready 42\n')
  socket.emit('close')
  assert.match(await reaper.reap(), /ended before it answered/)
  assert.deepEqual(killed, [])
})

test('Reaper: timeout', async () => {
  const { socket, reaper } = fakeReaper()
  socket.emit('data', 'ready 42\n')
  assert.match(await reaper.reap(), /did not answer within/)
})

test('Reaper: a throwing kill does not reject', async () => {
  const { socket, reaper } = fakeReaper({
    kill: () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    },
  })
  socket.emit('data', 'ready 42\n')
  const p = reaper.reap()
  socket.emit('data', 'done 1\n')
  assert.equal(await p, undefined)
})

// reaper.pl and inner.sh in real sandboxes. Every profile denies signals to
// processes outside the sandbox (except signal 0 in one), so that a broken
// check cannot kill the test's processes.
const sandboxExec = '/usr/bin/sandbox-exec'
const macOS = process.platform === 'darwin' && fs.existsSync(sandboxExec)

function tmpdir() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reaper-test-')))
  return d
}

// Runs argv in a sandbox with fd 3 as a socket; resolves to { lines, code }
// once the process exits and its stdout, stderr, and fd 3 close. send: written
// to fd 3 after exit.
function runSandboxed(profile, argv, { env = {}, send } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(sandboxExec, ['-p', profile, ...argv], { env: { PATH: '/usr/bin:/bin', ...env }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    let data = ''
    let code
    let closed = false
    let stdioClosed = false
    const done = () => {
      if (code !== undefined && closed && stdioClosed) resolve({ lines: data.split('\n').filter(Boolean), code, out, err })
    }
    child.stdio[3].on('data', (d) => (data += d))
    child.stdio[3].on('close', () => {
      closed = true
      done()
    })
    // Bun's close of the child waits for stdout and stderr, but not for fd 3.
    child.on('close', () => {
      stdioClosed = true
      done()
    })
    child.on('error', reject)
    child.on('exit', (c) => {
      code = c
      if (send) child.stdio[3].write(send)
      done()
    })
    setTimeout(() => reject(new Error(`timeout: ${data} ${out} ${err}`)), 10000).unref()
  })
}

function startSleep() {
  const s = spawn('/bin/sleep', ['60'], { stdio: 'ignore' })
  return s
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const denyMarker = (marker) => `(deny file-read-data (literal "${marker}"))`

test('reaper.pl refuses when it can send signal 0 outside', { skip: !macOS }, async () => {
  const d = tmpdir()
  const marker = path.join(d, 'marker')
  fs.writeFileSync(marker, '')
  const outside = startSleep()
  try {
    // The marker check passes; only signal 0 reaching outside makes it refuse.
    const profile = `(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))(allow signal (signal-number 0))${denyMarker(marker)}`
    const r = await runSandboxed(profile, ['/usr/bin/perl', path.join(lib, 'reaper.pl'), String(outside.pid), marker])
    assert.deepEqual(r.lines, ['refused'])
    assert.equal(r.code, 0)
    assert.ok(alive(outside.pid))
  } finally {
    outside.kill()
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('reaper.pl refuses when it can read the marker', { skip: !macOS }, async () => {
  const d = tmpdir()
  const marker = path.join(d, 'marker')
  fs.writeFileSync(marker, '')
  const outside = startSleep()
  try {
    const profile = '(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))'
    for (const m of [marker, path.join(d, 'missing'), '', 'relative']) {
      const r = await runSandboxed(profile, ['/usr/bin/perl', path.join(lib, 'reaper.pl'), String(outside.pid), m])
      assert.deepEqual(r.lines, ['refused'], m)
      assert.equal(r.code, 0)
    }
    assert.ok(alive(outside.pid))
  } finally {
    outside.kill()
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('reaper.pl refuses a launcher pid that is not alive or not a pid', { skip: !macOS }, async () => {
  const d = tmpdir()
  const marker = path.join(d, 'marker')
  fs.writeFileSync(marker, '')
  try {
    const profile = `(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))${denyMarker(marker)}`
    // A pid in the range whose process has ended (and has been reaped).
    const ended = spawn('/usr/bin/true', [], { stdio: 'ignore' })
    await new Promise((res) => ended.on('exit', res))
    for (const pid of ['', '0', '1', 'x', '-1', '99999999', String(ended.pid)]) {
      const r = await runSandboxed(profile, ['/usr/bin/perl', path.join(lib, 'reaper.pl'), pid, marker])
      assert.deepEqual(r.lines, ['refused'], pid)
    }
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('inner.sh and reaper.pl end the processes left in the sandbox', { skip: !macOS }, async () => {
  const d = tmpdir()
  const marker = path.join(d, 'marker')
  fs.writeFileSync(marker, '')
  const outside = startSleep()
  try {
    const profile = `(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))${denyMarker(marker)}`
    // A process in the group, a detached one, and one that keeps changing its pid.
    const script = [
      `/bin/sleep 60 & echo $! > ${d}/group.pid`,
      `/usr/bin/perl -MPOSIX -e 'fork and exit; POSIX::setsid(); open(my $f, ">", "${d}/setsid.pid"); print $f $$; close $f; sleep 60'`,
      // The hopper writes its current pid to hopper.pid each time, through a
      // file of its own and rename, so that a kill while it writes cannot
      // leave hopper.pid empty.
      `/usr/bin/perl -e 'fork and exit; while (1) { my $p = fork; exit 0 if $p; open(my $f, ">", "${d}/hopper.pid.$$"); print $f $$; close $f; rename("${d}/hopper.pid.$$", "${d}/hopper.pid"); select(undef, undef, undef, 0.001) }'`,
      // fd 3 is not open for the command.
      `{ : >&3; } 2>/dev/null && echo fd3-open || echo fd3-closed`,
      '/bin/sleep 0.3',
      'exit 7',
    ].join('\n')
    const r = await runSandboxed(profile, ['/bin/bash', path.join(lib, 'inner.sh'), '/bin/bash', '-c', script], {
      env: { SBX_PATH: '/usr/bin:/bin', SBX_LAUNCHER_PID: String(outside.pid), SBX_MARKER: marker },
      send: 'kill\n',
    })
    assert.equal(r.code, 7)
    assert.equal(r.out, 'fd3-closed\n')
    assert.equal(r.lines.length, 2, JSON.stringify(r.lines))
    assert.match(r.lines[0], /^ready [0-9]+$/)
    assert.match(r.lines[1], /^done [0-9]+$/)
    // A pid read as 0 would pass signal 0 to the test's own process group.
    const pidOf = (name, s) => {
      if (!/^[1-9][0-9]*$/.test(s.trim())) assert.fail(`${name} is not a pid: ${JSON.stringify(s)}`)
      return Number(s)
    }
    const pids = ['group.pid', 'setsid.pid'].map((n) => pidOf(n, fs.readFileSync(path.join(d, n), 'utf8')))
    const reaperPid = Number(r.lines[0].split(' ')[1])
    const hopper = () => fs.readFileSync(path.join(d, 'hopper.pid'), 'utf8')
    const hopperAtDone = hopper()
    const hopperPid = pidOf('hopper.pid', hopperAtDone)
    await new Promise((res) => setTimeout(res, 200))
    // The hopper stopped changing its pid, and its last one is gone.
    assert.equal(hopper(), hopperAtDone)
    for (const pid of [...pids, hopperPid, reaperPid]) assert.ok(!alive(pid), `pid ${pid} still runs`)
    assert.ok(alive(outside.pid))
  } finally {
    outside.kill()
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('reaper.pl ends them when the launcher goes away (EOF)', { skip: !macOS }, async () => {
  const d = tmpdir()
  const marker = path.join(d, 'marker')
  fs.writeFileSync(marker, '')
  const outside = startSleep()
  try {
    const profile = `(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))${denyMarker(marker)}`
    const child = spawn(sandboxExec, ['-p', profile, '/bin/bash', path.join(lib, 'inner.sh'), '/bin/sleep', '60'], {
      env: { PATH: '/usr/bin:/bin', SBX_PATH: '/usr/bin:/bin', SBX_LAUNCHER_PID: String(outside.pid), SBX_MARKER: marker },
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    })
    const ready = await new Promise((res) => child.stdio[3].once('data', (b) => res(String(b))))
    assert.match(ready, /^ready [0-9]+\n$/)
    const exited = new Promise((res) => child.on('exit', (code, sig) => res(sig)))
    // The launcher's end of the socket closes: the running command is ended too.
    child.stdio[3].destroy()
    assert.equal(await exited, 'SIGKILL')
    assert.ok(alive(outside.pid))
  } finally {
    outside.kill()
    fs.rmSync(d, { recursive: true, force: true })
  }
})

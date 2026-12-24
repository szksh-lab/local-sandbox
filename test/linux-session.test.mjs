// The helpers in C for Linux: outer-session, inner-session and socat-session.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sendCommand, serveSigning, signalSender } from '../lib/linux-channel.mjs'
import { loadNative, nativePath, openPty } from '../lib/pty.mjs'
import { makeTmpdir } from './tmpdir.mjs'

const srcDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const skip = (process.platform !== 'linux' || !fs.existsSync('/usr/bin/gcc')) && 'needs Linux and gcc'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const helpers = new Map()
function compiled(name) {
  if (!helpers.has(name)) {
    const file = path.join(makeTmpdir('session-test-'), name)
    const r = spawnSync('/usr/bin/gcc', ['-O2', '-Wall', '-Wextra', '-Werror', '-static', '-o', file, path.join(srcDir, `lib/${name}.c`)], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    helpers.set(name, file)
  }
  return helpers.get(name)
}

// Runs a command under inner-session (not in a sandbox). Returns the output,
// the lines on fd 3 and the exit code.
async function inner(command, { onLine = () => {}, sign = async () => ({}), writable = ['/tmp'], stop = () => {} } = {}) {
  const child = spawn(compiled('inner-session'), ['nopty'], { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], detached: true })
  let output = ''
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (output += d))
  const send = signalSender(child.stdio[3])
  sendCommand(child.stdio[3], { writable, argv: command })
  stop(child)
  serveSigning(child.stdio[4], sign, { maxBytes: 1024 * 1024 })
  const lines = []
  let buf = ''
  child.stdio[3].on('data', (d) => {
    const parts = (buf + d).split('\n')
    buf = parts.pop()
    for (const l of parts) {
      lines.push(l)
      onLine(l, send)
    }
  })
  const told = new Promise((resolve) => child.stdio[3].on('close', resolve))
  const code = await new Promise((resolve) => child.on('close', resolve))
  await told
  // The relay of signing: in a sandbox it ends with the PID namespace.
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {}
  return { code, lines, output }
}

test('inner-session passes the exit code, or 128 + the signal', { skip }, async () => {
  assert.deepEqual(await inner(['/bin/sh', '-c', 'exit 7']), { code: 7, lines: ['started'], output: '' })
  assert.equal((await inner(['/bin/sh', '-c', 'kill -TERM $$'])).code, 143)
  assert.equal((await inner(['/nonexistent'])).code, 127)
})

test('inner-session gets long arguments as they are', { skip }, async () => {
  const args = ["it's \"b\"\n", '', '日本', ...Array(20000).fill('src/components/file.ts')]
  const r = await inner(['/bin/bash', '-c', 'printf "%s|" "${@:1:3}"; echo "$#"', 'bash', ...args])
  assert.deepEqual([r.code, r.output], [0, `it's "b"\n||日本|${args.length}\n`])
})

test('inner-session signals the command, and tells when it stops and continues', { skip }, async () => {
  const { SIGSTOP } = os.constants.signals
  const r = await inner(['/bin/bash', '-c', 'trap "echo int; exit 5" INT; echo ready; while :; do sleep 0.05; done'], {
    onLine: async (l, send) => {
      if (l === 'started') {
        await sleep(300)
        send('SIGSTOP')
      } else if (l === `stop ${SIGSTOP}`) send('SIGCONT')
      else if (l === 'cont') send('SIGINT')
    },
  })
  assert.deepEqual(r, { code: 5, lines: ['started', `stop ${SIGSTOP}`, 'cont'], output: 'ready\nint\n' })
})

test('inner-session loses no signal sent before the command started', { skip }, async () => {
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    for (let i = 0; i < 15; i++) {
      const r = await inner(['/bin/sleep', '0.3'], { stop: (c) => signalSender(c.stdio[3])(sig) })
      assert.equal(r.code, code)
    }
  }
})

test('inner-session lets the command write only below the paths given, not to a named pipe elsewhere', { skip }, async () => {
  const dir = makeTmpdir('write-')
  fs.mkdirSync(path.join(dir, 'w/a'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'w/b'))
  spawnSync('/usr/bin/mkfifo', [path.join(dir, 'fifo')])
  const script = `cd ${dir}; echo x >w/a/f && mv w/a/f w/b/g && ln w/b/g w/a/h && rm w/b/g && echo x >/dev/null && echo written
    for f in fifo new; do /bin/sh -c "echo x >$f" 2>/dev/null; echo $?; done; mkdir d 2>/dev/null; echo $?`
  const r = await inner(['/bin/sh', '-c', script], { writable: [path.join(dir, 'w')] })
  assert.equal(r.output, 'written\n2\n2\n1\n')
})

test('inner-session ends when its launcher is gone', { skip }, async () => {
  // Without the output, which the test waits for.
  const command = ['/bin/sh', '-c', 'exec sleep 2 >/dev/null 2>&1']
  assert.equal((await inner(command, { stop: (c) => setTimeout(() => c.stdio[3].destroy(), 200) })).code, 125)
  assert.equal((await inner(command, { stop: (c) => c.stdio[3].destroy() })).code, 125)
})

test('the command gets neither socket', { skip }, async () => {
  const { output } = await inner(['/bin/sh', '-c', 'readlink /proc/self/fd/3 /proc/self/fd/4 || true; echo end'])
  assert.equal(output, 'end\n')
})

const FILTER = `
import socket, ctypes, os
libc = ctypes.CDLL(None, use_errno=True)
def pair(family, kind):
    try:
        socket.socketpair(family, kind)
        return 'ok'
    except OSError as e:
        return e.errno
for kind in (1, 1 | 0o2000000, 2, 3, 5, 3 | 0o4000):
    print(kind, pair(socket.AF_UNIX, kind))
for n in {'x86_64': (248, 249, 250), 'aarch64': (217, 218, 219)}[os.uname().machine]:
    print(n, libc.syscall(n, 0, 0, 0, 0, 0), ctypes.get_errno())
`
test('the filter refuses keyrings, and socket pairs that can send elsewhere', { skip: skip || (!fs.existsSync('/usr/bin/python3') && 'needs python3') }, async () => {
  const { output } = await inner(['/usr/bin/python3', '-c', FILTER])
  const calls = process.arch === 'x64' ? [248, 249, 250] : [217, 218, 219]
  assert.deepEqual(output.trim().split('\n'), ['1 ok', `${1 | 0o2000000} ok`, '2 1', '3 1', '5 ok', `${3 | 0o4000} 1`, ...calls.map((n) => `${n} -1 1`)])
})

test('gpg-sign gets its answer through the relay in the sandbox', { skip }, async () => {
  const sign = async (p) => ({ code: 3, stdout: Buffer.from(`signed ${p}`).toString('base64') })
  const r = await inner(['/bin/sh', '-c', 'for i in 1 2; do printf "data $i\n" | "$0" --status-fd=2 -bsau key; done', path.join(srcDir, 'lib/gpg-sign')], { sign })
  assert.deepEqual([r.code, r.output], [3, 'signed data 1\nsigned data 2\n'])
})

// Runs a program under outer-session with files (paths) or other stdio.
async function outer(script, { stdio = ['ignore', 'pipe', 'pipe'], pty = false, ppid = process.pid } = {}) {
  const child = spawn(compiled('outer-session'), [String(ppid), pty ? 'pty' : 'nopty', '/bin/bash', '-c', script], { stdio: [...stdio, 'pipe', 'pipe'], detached: true })
  let output = ''
  for (const s of [child.stdout, child.stderr]) s?.on('data', (d) => (output += d))
  const code = await new Promise((resolve) => child.on('close', resolve))
  return { code, output }
}

test('outer-session gives pipes for files, and the files get everything in order', { skip }, async () => {
  const dir = makeTmpdir('outer-')
  const at = (n) => path.join(dir, n)
  fs.writeFileSync(at('in'), 'input\n')
  fs.writeFileSync(at('out'), 'before\n')
  const fds = [fs.openSync(at('in'), 'r+'), fs.openSync(at('out'), 'a+')]
  // Opening them again must not reach the files.
  const script = 'cat; for i in 1 2 3; do echo o$i; echo e$i >&2; done; (exec 5</proc/self/fd/1; timeout 0.2 cat <&5 >/dev/null); echo evil >/proc/self/fd/0; seq 20000; exit 4'
  const { code } = await outer(script, { stdio: [fds[0], fds[1], fds[1]] })
  for (const fd of fds) fs.closeSync(fd)
  assert.equal(code, 4)
  assert.equal(fs.readFileSync(at('in'), 'utf8'), 'input\n')
  const lines = fs.readFileSync(at('out'), 'utf8').split('\n')
  assert.deepEqual(lines.slice(0, 8), ['before', 'input', 'o1', 'e1', 'o2', 'e2', 'o3', 'e3'])
  assert.equal(lines.at(-2), '20000')
})

test('outer-session leaves the rest of the input for the next reader', { skip }, async () => {
  const file = path.join(makeTmpdir('outer-'), 'in')
  fs.writeFileSync(file, `a\nb\n${'x'.repeat(300000)}`)
  const fd = fs.openSync(file, 'r')
  const stdio = [fd, 'pipe', 'pipe']
  const rest = Buffer.alloc(2)
  await outer('sleep 0.1', { stdio })
  // bash reads a line from a pipe byte by byte.
  assert.equal((await outer('read -r l; echo "$l"', { stdio })).output, 'a\n')
  fs.readSync(fd, rest)
  assert.equal(rest.toString(), 'b\n')
  assert.equal((await outer('head -c 200000 >/dev/null; exec cat | wc -c', { stdio })).output.trim(), '100000')
  assert.equal((await outer('exec <&-; exit 3', { stdio })).code, 3)
  fs.closeSync(fd)
})

test('outer-session tells that a file could not be written, and does not end with 0', { skip }, async () => {
  const script = 'ulimit -f 1; trap "" XFSZ; exec "$0" "$PPID" nopty /bin/bash -c "head -c 40000 /dev/zero; exit $2" 3<&0 4<&0 >"$1"'
  const run = (code) => spawnSync('/bin/bash', ['-c', script, compiled('outer-session'), path.join(makeTmpdir('outer-'), 'out'), String(code)], { encoding: 'utf8' })
  for (const [code, want] of [[0, 1], [5, 5]]) {
    const r = run(code)
    assert.deepEqual([r.status, r.stderr], [want, 'sandbox: writing the redirected file: File too large\n'])
  }
})

test('outer-session waits for what its program leaves', { skip }, async () => {
  const start = Date.now()
  assert.equal((await outer('(setsid sleep 0.5 </dev/null >/dev/null 2>&1 &); exit 6')).code, 6)
  assert.ok(Date.now() - start >= 450)
})

test('outer-session does not start without its launcher, and ends with it', { skip }, async () => {
  assert.deepEqual(await outer('echo no', { ppid: 1 }), { code: 125, output: '' })
  const mark = `sleep 98.${process.pid}`
  // $$: the shell that starts it and is killed.
  const sh = spawn('/bin/bash', ['-c', `"$0" $$ nopty ${mark.replace('sleep', '/bin/sleep')} 3<&0 4<&0 & wait`, compiled('outer-session')], { stdio: 'ignore' })
  const running = () => spawnSync('/usr/bin/pgrep', ['-f', mark.replace('.', '\\.')], { encoding: 'utf8' }).stdout.trim() !== ''
  await sleep(300)
  assert.equal(running(), true)
  sh.kill('SIGKILL')
  await sleep(300)
  assert.equal(running(), false)
})

test('outer-session makes the pty the controlling terminal', { skip: skip || (!fs.existsSync(nativePath(srcDir)) && 'needs node-pty') }, async () => {
  const pty = openPty(loadNative(nativePath(srcDir)), { cols: 80, rows: 24 })
  try {
    const { code } = await outer('[ "$(ps -o tty= -p $$)" = "$(tty | cut -c6-)" ] && : >/dev/tty', { pty: true, stdio: [pty.slave, pty.slave, pty.slave] })
    assert.equal(code, 0)
  } finally {
    fs.closeSync(pty.slave)
    fs.closeSync(pty.master)
  }
})

test('socat-session is not in the process group of the launcher, and ends with its parent', { skip: skip || (!fs.existsSync('/usr/bin/socat') && 'needs socat') }, async () => {
  const sock = path.join(makeTmpdir('socat-'), 's')
  const sh = spawn('/bin/bash', ['-c', '"$0" "UNIX-LISTEN:$1" /dev/null & wait', compiled('socat-session'), sock], { stdio: 'ignore' })
  await sleep(300)
  const ps = () => spawnSync('/usr/bin/pgrep', ['-f', `UNIX-LISTEN:${sock}`], { encoding: 'utf8' }).stdout.trim().split('\n').filter((p) => p && Number(p) !== sh.pid)
  const [pid] = ps()
  assert.ok(pid)
  assert.equal(spawnSync('/bin/ps', ['-o', 'pgid=', '-p', pid], { encoding: 'utf8' }).stdout.trim(), pid)
  sh.kill('SIGKILL')
  await sleep(300)
  assert.deepEqual(ps(), [])
})

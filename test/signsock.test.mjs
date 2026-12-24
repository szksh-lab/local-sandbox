import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { test } from 'node:test'
import { removeStaleSignSocks, signSockPath } from '../lib/signsock.mjs'
import { makeTmpdir } from './tmpdir.mjs'

// A short directory: a socket path has at most 104 bytes on macOS.
const tmpDir = () => makeTmpdir('sbx-ss-')

function listen(p) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(p, () => resolve(server))
  })
}

// srt's profile lets the sandbox bind only the sockets of allowUnixSockets,
// so the tests making sockets are skipped there (sbx npm test).
const noSockets = await (async () => {
  const p = path.join(tmpDir(), 'probe.sock')
  try {
    const server = await listen(p)
    await new Promise((resolve) => server.close(resolve))
    return false
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') return 'unix sockets cannot be bound here (sandbox)'
    throw e
  }
})()

const close = (servers) => Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))))

test('signSockPath gives the same pid another path each time', () => {
  const dir = tmpDir()
  const a = signSockPath({ dir, pid: 123 })
  const b = signSockPath({ dir, pid: 123 })
  assert.equal(path.dirname(a), dir)
  assert.match(path.basename(a), /^sign-123-[0-9a-f]{16}\.sock$/)
  assert.notEqual(a, b)
})

test('removeStaleSignSocks removes only the sockets of launchers not running', { skip: noSockets }, async () => {
  const dir = tmpDir()
  const dead = signSockPath({ dir, pid: 10 })
  const deadOld = path.join(dir, 'sign-11.sock')
  const running = signSockPath({ dir, pid: 20 })
  const runningOld = path.join(dir, 'sign-21.sock')
  // Sockets of other names.
  const others = ['sign-x.sock', 'sign-12-xyz.sock', 'sign-13-0123456789abcdef.sock.bak', 'other-14.sock'].map((n) => path.join(dir, n))
  // Servers are closed only after the check: closing removes the socket.
  const servers = await Promise.all([dead, deadOld, running, runningOld, ...others].map(listen))
  try {
    // Entries that are not sockets.
    fs.writeFileSync(path.join(dir, 'sign-15.sock'), '')
    fs.mkdirSync(path.join(dir, 'sign-16-0123456789abcdef.sock'))
    const target = path.join(tmpDir(), 'target.sock')
    servers.push(await listen(target))
    fs.symlinkSync(target, path.join(dir, 'sign-17.sock'))
    const asked = []
    removeStaleSignSocks({
      dir,
      alive: (pid) => {
        asked.push(pid)
        return pid === 20 || pid === 21
      },
    })
    assert.deepEqual(
      asked.sort((a, b) => a - b),
      [10, 11, 20, 21],
    )
    assert.deepEqual(
      fs.readdirSync(dir).sort(),
      [path.basename(running), 'sign-21.sock', ...others.map((p) => path.basename(p)), 'sign-15.sock', 'sign-16-0123456789abcdef.sock', 'sign-17.sock'].sort(),
    )
    assert.equal(fs.existsSync(target), true)
  } finally {
    await close(servers)
  }
})

test('removeStaleSignSocks does nothing if the directory is missing', () => {
  const logs = []
  removeStaleSignSocks({ dir: path.join(tmpDir(), 'missing'), alive: () => false, log: (...a) => logs.push(a) })
  assert.deepEqual(logs, [])
})

test('removeStaleSignSocks logs what it cannot remove and goes on', { skip: noSockets || (process.getuid?.() === 0 && 'root can remove anything') }, async () => {
  const dir = tmpDir()
  const a = signSockPath({ dir, pid: 10 })
  const servers = [await listen(a)]
  fs.chmodSync(dir, 0o500)
  try {
    const logs = []
    removeStaleSignSocks({ dir, alive: () => false, log: (...args) => logs.push(args.join(' ')) })
    assert.equal(logs.length, 1)
    assert.match(logs[0], /^sign: cannot remove /)
    assert.equal(fs.existsSync(a), true)
  } finally {
    fs.chmodSync(dir, 0o700)
    await close(servers)
  }
})

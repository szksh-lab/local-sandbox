import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { serveSigning, signalSender } from '../lib/linux-channel.mjs'
import { directoryFds, linuxHelpers, makeTmpDir, removeStaleTmpDirs, startProblem } from '../lib/linux-start.mjs'
import { makeTmpdir } from './tmpdir.mjs'

const helpers = linuxHelpers('/opt/ls')
const ok = { exists: () => true, run: () => ({ status: 0 }) }

test('startProblem tells what is missing', () => {
  assert.equal(startProblem(helpers, ok), undefined)
  assert.match(startProblem(helpers, { ...ok, exists: (p) => p !== '/usr/bin/rg' && p !== '/usr/bin/bwrap' }), /^\/usr\/bin\/bwrap, \/usr\/bin\/rg not found\. Install bubblewrap ripgrep with apt\. See "Linux" in README$/)
  assert.match(startProblem(helpers, { ...ok, exists: (p) => p !== helpers.applySeccomp }), /apply-seccomp is missing/)
})

test('startProblem starts a sandbox up to the seccomp helper, and tells why it fails', () => {
  let args
  const run = (file, a) => {
    args = [file, ...a]
    return { status: 1, stderr: 'bwrap: setting up uid map: Permission denied\n' }
  }
  assert.match(startProblem(helpers, { ...ok, run }), /cannot start a sandbox: bwrap: setting up uid map: Permission denied\n.*AppArmor/)
  assert.equal(args[0], '/usr/bin/bwrap')
  assert.deepEqual(args.slice(-2), [helpers.applySeccomp, '/bin/true'])
  assert.match(startProblem(helpers, { ...ok, run: () => ({ status: null, signal: 'SIGTERM', stderr: '' }) }), /it ended with SIGTERM/)
})

test('removes the directories of launchers that are gone, and nothing else', () => {
  const parent = makeTmpdir('stale-')
  const mine = makeTmpDir({ parent, pid: 11 })
  const gone = makeTmpDir({ parent, pid: 12 })
  fs.writeFileSync(path.join(gone, 'x.sock'), '')
  const other = path.join(parent, 'local-sandbox-12-x')
  fs.mkdirSync(other)
  const link = path.join(parent, `local-sandbox-12-${'0'.repeat(16)}`)
  fs.symlinkSync(other, link)
  assert.equal(fs.statSync(mine).mode & 0o777, 0o700)
  removeStaleTmpDirs({ parent, alive: (pid) => pid === 11, uid: process.getuid() + 1 })
  assert.ok(fs.existsSync(gone), 'of another user')
  removeStaleTmpDirs({ parent, alive: (pid) => pid === 11 })
  assert.deepEqual(fs.readdirSync(parent).sort(), [mine, other, link].map((p) => path.basename(p)).sort())
})

test('directoryFds finds directories', () => {
  const dir = fs.openSync(makeTmpdir('fd-'), 'r')
  const file = fs.openSync('/dev/null', 'r')
  try {
    assert.deepEqual(directoryFds([file, dir, 99999]), [dir])
  } finally {
    fs.closeSync(dir)
    fs.closeSync(file)
  }
})

class FakeSocket extends EventEmitter {
  out = ''
  destroyed = false
  write(d) {
    this.out += d.toString()
  }
  destroy() {
    this.destroyed = true
    this.emit('close')
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const frame = (s) => `${Buffer.byteLength(s)}\n${s}`

test('signals are sent by number, and none after the socket closed', () => {
  const s = new FakeSocket()
  const send = signalSender(s)
  send('SIGINT')
  send('SIGCONT')
  assert.equal(s.out, `sig 2\nsig ${os.constants.signals.SIGCONT}\n`)
  s.destroy()
  send('SIGINT')
  assert.equal(s.out.split('\n').length, 3)
})

test('signing requests are answered in order, however they are cut', async () => {
  const s = new FakeSocket()
  serveSigning(s, async (p) => {
    await sleep(p.toString() === 'one' ? 20 : 0)
    return { got: p.toString() }
  }, { maxBytes: 100 })
  const all = Buffer.from(frame('one') + frame('') + frame('日本'))
  for (const b of all) s.emit('data', Buffer.from([b]))
  await sleep(60)
  assert.equal(s.out, [{ got: 'one' }, { got: '' }, { got: '日本' }].map((o) => frame(JSON.stringify(o))).join(''))
})

test('a failure to sign is answered, and unexpected data closes the socket', async () => {
  const s = new FakeSocket()
  serveSigning(s, () => Promise.reject(new Error('x')), { maxBytes: 100 })
  s.emit('data', Buffer.from(frame('a')))
  await sleep(5)
  assert.equal(s.out, frame('{"code":1}'))
  for (const bad of ['101\n', 'x\n', '-1\n', '\n', '1'.repeat(17), 'y'.repeat(201)]) {
    const s = new FakeSocket()
    serveSigning(s, async () => ({}), { maxBytes: 100 })
    s.emit('data', Buffer.from(bad))
    assert.equal(s.destroyed, true, bad)
  }
})

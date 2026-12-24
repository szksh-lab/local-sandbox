import assert from 'node:assert/strict'
import { test } from 'node:test'
import { completeCommand, quote, splitWords, tooManyMessage } from '../lib/linux-wrap.mjs'

const APPLY = '/opt/ls/libexec/apply-seccomp'
const filesystem = {
  shown: ['/home/u/a b', '/home/u/gone'],
  dirs: ['/home/u', '/home/u/.config'],
  symlinks: [{ path: '/home/u/repos', target: '/data/it\'s' }],
  readOnly: ['/home/u', '/run/user'],
  entries: new Map([['/home/u', 5000], ['/home/u/.config', 3]]),
}
const inner = (apply = APPLY) => `/bin/bash -c ${quote(`{ socat; } &\nSRT_ALLOW_NESTED_USERNS=0 ${apply} /bin/bash -c 'x y'`)}`
const HEAD = ['--new-session', '--die-with-parent', '--unshare-net', '--setenv', 'A', "it's --unshare-pid"]
const MOUNTS = ['--ro-bind', '/', '/', '--tmpfs', '/home/u', '--ro-bind', '/home/u/a b', '/home/u/a b', '--bind', '/home/u/w', '/home/u/w']
const TAIL = ['--dev', '/dev', '--unshare-pid', '--unshare-user', '--cap-drop', 'ALL', '--proc', '/proc', '--unsetenv', 'X']
const command = ({ head = HEAD, mounts = MOUNTS, tail = TAIL, cmd = ['/bin/bash', '-c', inner()], bwrap = '/usr/bin/bwrap' } = {}) =>
  [bwrap, ...head, ...mounts, ...tail, '--', ...cmd].map(quote).join(' ')
const opts = { applyPath: APPLY, filesystem, workdir: '/home/u/work' }

test('splitWords is the inverse of quote', () => {
  for (const words of [['a', "it's", '', 'a b', "''", '"', '$x\n`y`\\', '=a', 'k=v'], ["'"]]) assert.deepEqual(splitWords(words.map(quote).join(' ')), words)
  for (const s of ['a $b', "a 'b", 'a;b', 'a "b"', 'a\nb', 'a|b']) assert.throws(() => splitWords(s), /cannot read it/, s)
})

test('adds the mounts before /dev, the IPC namespace and the directory', () => {
  const r = completeCommand(command(), opts)
  assert.deepEqual(r.argv, ['/usr/bin/bwrap', '--args', '5', '--', '/bin/bash', '-c', inner()])
  assert.deepEqual(r.writable, ['/home/u/w'])
  assert.deepEqual(r.options, [
    ...HEAD,
    // What is shown may be gone: '--ro-bind-try'.
    ...MOUNTS.map((w, i) => (i === 5 ? '--ro-bind-try' : w)),
    ...['--dir', '/home/u', '--dir', '/home/u/.config', '--symlink', "/data/it's", '/home/u/repos', '--remount-ro', '/home/u', '--remount-ro', '/run/user'],
    ...TAIL,
    ...['--unshare-ipc', '--chdir', '/home/u/work'],
  ])
})

test('no new session with a pty, so that it can be the controlling terminal', () => {
  const argv = completeCommand(command(), { ...opts, pty: true }).options
  assert.equal(argv.includes('--new-session'), false)
  assert.equal(argv.includes('--die-with-parent'), true)
})

test('reads the mounts srt passed by a file', () => {
  const file = `/proc/${process.pid}/fd/12`
  const words = ['/bin/sh', '-c', 'exec 9<"$1" && shift && exec "$@"', 'srt-args', file, '/usr/bin/bwrap', ...HEAD, '--args', '9', ...TAIL, '--', '/bin/bash', '-c', inner()]
  const readFile = (f) => {
    assert.equal(f, file)
    return MOUNTS.map((w) => `${w}\0`).join('')
  }
  assert.deepEqual(completeCommand(words.map(quote).join(' '), { ...opts, readFile }), completeCommand(command(), opts))
  assert.throws(() => completeCommand(words.map(quote).join(' '), { ...opts, readFile: () => '--tmpfs' }), /is cut/)
  words[4] = '/tmp/x'
  assert.throws(() => completeCommand(words.map(quote).join(' '), { ...opts, readFile }), /the arguments are in/)
})

test('refuses a command of another shape', () => {
  const without = (list, ...names) => list.filter((w) => !names.includes(w))
  const cases = {
    'another bwrap': { bwrap: 'bwrap' },
    'no network namespace': { head: without(HEAD, '--unshare-net') },
    'no new session': { head: without(HEAD, '--new-session') },
    'no --die-with-parent': { head: without(HEAD, '--die-with-parent') },
    'no PID namespace': { tail: without(TAIL, '--unshare-pid') },
    'no user namespace': { tail: without(TAIL, '--unshare-user') },
    'capabilities': { tail: without(TAIL, '--cap-drop', 'ALL') },
    'an unknown option': { head: [...HEAD, '--share-net'] },
    'a writable root': { mounts: ['--bind', '/', '/', ...MOUNTS.slice(3)] },
    'the proc of the host': { tail: [...without(TAIL, '--proc', '/proc'), '--bind', '/proc', '/proc'] },
    'another shell': { cmd: ['/usr/local/bin/bash', '-c', inner()] },
    'no seccomp helper': { cmd: ['/bin/bash', '-c', `/bin/bash -c ${quote('x y')}`] },
    'another seccomp helper': { cmd: ['/bin/bash', '-c', inner('/home/u/apply-seccomp')] },
  }
  for (const [name, c] of Object.entries(cases)) assert.throws(() => completeCommand(command(c), opts), /unexpected sandbox command/, name)
})

test('over the limit of bubblewrap, names the directories with many entries', () => {
  const mounts = [...MOUNTS, ...Array.from({ length: 3000 }, (_, i) => ['--ro-bind', `/home/u/${i}`, `/home/u/${i}`]).flat()]
  assert.throws(() => completeCommand(command({ mounts }), opts), /too many files.*\n  \/home\/u: 5000 entries\n  \/home\/u\/\.config: 3 entries$/s)
  assert.match(tooManyMessage(new Map([['/a', 1]])), /\/a: 1 entries/)
})

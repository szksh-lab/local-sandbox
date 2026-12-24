// Linux: the command srt makes (a shell-quoted bubblewrap command), checked
// and completed. srt has no setting for what is added here. The command must
// have the shape srt v0.0.84 makes; anything else is refused, because a
// missing part would mean a weaker sandbox.
import fs from 'node:fs'

export const BWRAP = '/usr/bin/bwrap'
export const SHELL = '/bin/bash'
export const ARGS_FD = 5
// What bubblewrap takes at most.
const MAX_ARGS = 9000

// The options srt uses, with the number of their arguments.
const OPTIONS = new Map([
  ['--new-session', 0],
  ['--die-with-parent', 0],
  ['--unshare-net', 0],
  ['--unshare-pid', 0],
  ['--unshare-user', 0],
  ['--bind', 2],
  ['--ro-bind', 2],
  ['--setenv', 2],
  ['--unsetenv', 1],
  ['--tmpfs', 1],
  ['--dev', 1],
  ['--proc', 1],
  ['--cap-drop', 1],
])

const refuse = (why) => {
  throw new Error(`unexpected sandbox command: ${why}`)
}

// Quotes one word as srt does.
export function quote(s) {
  if (/^[A-Za-z0-9_./:@+,-][A-Za-z0-9_./:=@+,-]*$/.test(s)) return s
  return `'${s.replaceAll("'", `'"'"'`)}'`
}

// The words of a command made by quoting each: bare words, '...' and "'".
export function splitWords(s) {
  const words = []
  const re = /'([^']*)'|"(')"|([A-Za-z0-9_./:=@+,-]+)|( +)/y
  let word
  while (re.lastIndex < s.length) {
    const at = re.lastIndex
    const m = re.exec(s)
    if (!m) refuse(`cannot read it at ${at}`)
    if (m[4] !== undefined) {
      if (word !== undefined) words.push(word)
      word = undefined
    } else word = (word ?? '') + (m[1] ?? m[2] ?? m[3])
  }
  if (word !== undefined) words.push(word)
  return words
}

// Above about 124 KiB srt passes the mounts by a file, held open by this
// process: read them back, so that there is one form.
function inlineArgsFile(words, readFile) {
  if (words[0] === BWRAP) return words
  const [sh, c, script, name, file, bwrap, ...rest] = words
  if (sh !== '/bin/sh' || c !== '-c' || script !== 'exec 9<"$1" && shift && exec "$@"' || name !== 'srt-args') refuse('it does not start bwrap')
  if (!new RegExp(`^/proc/${process.pid}/fd/[0-9]+$`).test(file)) refuse(`the arguments are in ${file}`)
  const i = rest.findIndex((w, i) => w === '--args' && rest[i + 1] === '9')
  if (bwrap !== BWRAP || i === -1) refuse('it does not read the file of arguments')
  const mounts = readFile(file).split('\0')
  if (mounts.pop() !== '') refuse('the file of arguments is cut')
  return [bwrap, ...rest.slice(0, i), ...mounts, ...rest.slice(i + 2)]
}

// The options as [[name, ...arguments], ...], and the command after them.
function parse(words) {
  if (words[0] !== BWRAP) refuse(`it does not start ${BWRAP}`)
  const options = []
  let i = 1
  for (; words[i] !== '--'; ) {
    const n = OPTIONS.get(words[i])
    if (n === undefined) refuse(`the option ${words[i]}`)
    if (i + n >= words.length) refuse(`${words[i]} without its arguments`)
    options.push(words.slice(i, i + 1 + n))
    i += 1 + n
  }
  return { options, command: words.slice(i + 1) }
}

// How to start the sandbox, from the command of srt:
//   argv: bubblewrap, which reads its options from ARGS_FD
//   options: these options. They hold the password of the proxy, and every
//     user of the machine can read the command line of a process.
//   writable: the paths the sandbox can write below
//   applyPath: the seccomp helper it must use
//   filesystem: the result of linuxFilesystem
//   workdir: where to start the command. bwrap would go to the home
//     directory without a word if it could not go there.
//   pty: the command gets a pty of its own as its terminal. Without a new
//     session it can be the controlling terminal: the pty is the
//     launcher's, so typing into it (TIOCSTI) reaches only the sandbox.
export function completeCommand(wrapped, { applyPath, filesystem, workdir, pty = false, readFile = (f) => fs.readFileSync(f, 'utf8') }) {
  const { options, command } = parse(inlineArgsFile(splitWords(wrapped), readFile))
  const count = (name, ...args) => options.filter((o) => o[0] === name && args.every((a, i) => o[i + 1] === a)).length
  for (const o of [['--new-session'], ['--die-with-parent'], ['--unshare-net'], ['--unshare-pid'], ['--unshare-user'], ['--cap-drop', 'ALL'], ['--ro-bind', '/', '/'], ['--dev', '/dev'], ['--proc', '/proc']]) {
    if (count(...o) !== 1) refuse(`${o.join(' ')} is not there once`)
  }
  if (count('--cap-drop') !== 1 || count('--dev') !== 1 || count('--proc') !== 1) refuse('more than one --cap-drop, --dev or --proc')
  if (command.length !== 3 || command[0] !== SHELL || command[1] !== '-c') refuse(`it does not run ${SHELL} -c`)
  // srt goes on without the helper when it does not find it.
  const inner = splitWords(command[2])
  if (inner.length !== 3 || inner[0] !== SHELL || inner[1] !== '-c' || !inner[2].includes(`\nSRT_ALLOW_NESTED_USERNS=0 ${quote(applyPath)} ${SHELL} -c `)) {
    refuse('the seccomp helper is not used')
  }

  // An entry shown may be gone since it was listed (a temporary file, the lock of
  // another launcher). Nothing is hidden by these mounts.
  const shown = new Set(filesystem.shown)
  for (const o of options) if (o[0] === '--ro-bind' && o[1] === o[2] && shown.has(o[1])) o[0] = '--ro-bind-try'

  const at = options.findIndex((o) => o[0] === '--dev')
  const mounts = [
    ...filesystem.dirs.map((d) => ['--dir', d]),
    ...filesystem.symlinks.map((l) => ['--symlink', l.target, l.path]),
    ...filesystem.readOnly.map((d) => ['--remount-ro', d]),
  ]
  const all = [
    ...options.slice(0, at).filter((o) => !(pty && o[0] === '--new-session')),
    ...mounts,
    ...options.slice(at),
    // System V shared memory and semaphores, and POSIX message queues.
    ['--unshare-ipc'],
    ['--chdir', workdir],
  ].flat()
  if (all.length > MAX_ARGS) throw new Error(tooManyMessage(filesystem.entries))
  return {
    argv: [BWRAP, '--args', String(ARGS_FD), '--', ...command],
    options: all,
    writable: options.filter((o) => o[0] === '--bind').map((o) => o[2]),
  }
}

// Each entry of a directory that holds a hidden path takes a mount.
export function tooManyMessage(entries) {
  const top = [...entries].sort((a, b) => b[1] - a[1]).slice(0, 3)
  return `too many files to show in the sandbox (bubblewrap takes ${MAX_ARGS} arguments). Each entry directly in these directories takes 3, because they contain paths to hide. Move some of them into a subdirectory:\n${top.map(([d, n]) => `  ${d}: ${n} entries`).join('\n')}`
}

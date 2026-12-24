import { spawnSync } from 'node:child_process'

// The terminal the launcher was started on (/dev/ttysNNN), or undefined when
// stdin is not a terminal.
export function ownTty() {
  const r = spawnSync('/usr/bin/tty', { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' })
  const t = (r.stdout ?? '').trim()
  return r.status === 0 && /^\/dev\/ttys[0-9]+$/.test(t) ? t : undefined
}

// srt's allowPty lets the sandbox read, write and ioctl every /dev/ttys*.
// Interactive programs need ioctl on their own terminal (raw mode), but with
// all of it the sandbox could type into the user's shell (TIOCSTI: runs
// commands outside after the sandbox exits) or read other terminals (keys
// typed in other tabs).
export function ttyRules(tty) {
  if (!/^\/dev\/ttys[0-9]+$/.test(tty)) throw new Error(`unexpected tty: ${tty}`)
  return [
    '; local-sandbox: only the terminal sclaude/sbx was started on',
    `(deny file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys") (require-not (literal "${tty}"))))`,
    '(if (defined? (quote TIOCSTI)) (deny file-ioctl (ioctl-command TIOCSTI)))',
  ]
}

// pty mode (see pty.mjs): the sandbox gets a pty the launcher made, and
// uses it only through the descriptors it inherits. Opening the pty by its
// path is denied too (metadata stays readable, for tty(1)): the name is
// given to a new terminal soon after the pty is closed, and a process left
// in the sandbox could open that terminal. /dev/tty and reading /dev/stdin
// still work (checked with srt v0.0.84).
export function ptyRules(pty) {
  return [
    ...ttyRules(pty),
    '; local-sandbox: the pty only through the inherited descriptors',
    `(deny file-read-data file-write* (literal "${pty}"))`,
  ]
}

// Claude Code receives the OAuth redirect of MCP servers on a local port
// (MCP_OAUTH_CALLBACK_PORT). Allow listening on that one port only; srt's
// allowLocalBinding would allow every port and connecting to every local
// service.
export function oauthCallbackRules(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`unexpected port: ${port}`)
  return [
    '; local-sandbox: the OAuth callback port of Claude Code',
    `(allow network-bind (local ip "localhost:${port}"))`,
    `(allow network-inbound (local ip "localhost:${port}"))`,
  ]
}

// The name of an approved copy: installed/<tree>-<YYYYmmddHHMMSS>.
export const COPY_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})-[0-9]{14}$/

// Marks the sandbox so that sbx-ps can find its processes from outside, even
// detached (setsid) or with the environment cleared: sandbox_check(pid,
// "file-read-data", path) on the marker files tells local-sandbox's sandboxes
// (probe readable, local-sandbox not) and the copy that started them (the
// copy's own file not readable). The files are empty and the sandbox cannot
// write markerDir. Later rules win, so the allow comes first.
export function markerRules(markerDir, copyName) {
  if (!markerDir.startsWith('/') || /["\\\x00-\x1f\x7f]/.test(markerDir)) throw new Error(`unexpected marker directory: ${markerDir}`)
  if (!COPY_NAME.test(copyName)) throw new Error(`unexpected copy name: ${copyName}`)
  return [
    '; local-sandbox: markers for sbx-ps',
    `(allow file-read-data (subpath "${markerDir}"))`,
    `(deny file-read-data (literal "${markerDir}/local-sandbox"))`,
    `(deny file-read-data (literal "${markerDir}/${copyName}"))`,
  ]
}

// The command must start a sandbox of its own: reaper.pl's kill(-1) reaches
// every process of the sandbox it runs in. Inside another srt sandbox, srt
// wraps the command in /bin/sh -pc and may run it there without a new one.
export function assertNewSandbox(wrapped) {
  if (!/^(?:\/usr\/bin\/)?env /.test(wrapped)) throw new Error('unexpected sandbox command: it does not start a sandbox of its own')
}

// srt has no setting for the rules above, so append them to the end of the
// profile in the command wrapWithSandbox returns (Seatbelt: the last matching
// rule wins). The command must have the shape srt v0.0.84 makes
// (shell-quoted argv with the profile after sandbox-exec -p); anything else
// is refused. With `pty`, the profile must have srt's pty rules.
export function appendProfileRules(wrapped, ruleLines, { pty = false } = {}) {
  const head = " /usr/bin/sandbox-exec -p '"
  const start = wrapped.indexOf(head)
  if (start === -1 || wrapped.indexOf(head, start + 1) !== -1) {
    throw new Error('unexpected sandbox command: sandbox-exec -p not found exactly once')
  }
  const bodyStart = start + head.length
  // srt quotes each argument in single quotes, with a ' inside as '"'"'.
  let profile = ''
  let i = bodyStart
  for (;;) {
    const q = wrapped.indexOf("'", i)
    if (q === -1) throw new Error('unexpected sandbox command: unterminated profile')
    profile += wrapped.slice(i, q)
    if (wrapped.startsWith(`'"'"'`, q)) {
      profile += "'"
      i = q + 5
      continue
    }
    i = q
    break
  }
  const end = i // the closing quote
  // srt resolves the shell to its path (e.g. /opt/homebrew/bin/bash).
  if (!/^' (?:\/[^\s'"]+\/)?bash -c /.test(wrapped.slice(end))) {
    throw new Error('unexpected sandbox command: the profile is not followed by bash -c')
  }
  if (!profile.startsWith('(version 1)')) throw new Error('unexpected sandbox profile')
  if (pty && !profile.includes('(allow pseudo-tty)')) throw new Error('unexpected sandbox profile: no pty rules')
  const rules = ['', ...ruleLines, ''].join('\n')
  const quoted = `'${(profile + rules).replaceAll("'", `'"'"'`)}'`
  return wrapped.slice(0, start) + " /usr/bin/sandbox-exec -p " + quoted + wrapped.slice(end + 1)
}

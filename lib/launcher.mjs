// launcher: runs outside the sandbox. It starts the srt sandbox and its proxy,
// adds the GitHub tokens and the configured API headers to requests in the proxy,
// and signs commits for the sandbox. Secrets never enter the sandbox.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { SandboxManager } from '@anthropic-ai/sandbox-runtime'
import { expandHome as expandHomeOf, extraWriteRules, historyErrors, historyPath, injectTarget, installHistoryErrors, loadConfig, mergeHistory, oauthCallbackPort, readHistory, realpathLoose, scanExtraWrite, targetsOverlap, withHistory, writablePlaces, writableRoots } from './config.mjs'
import { McpOAuth, hostOf, mcpTarget, startProblems, withoutTargetTokens } from './mcp-oauth.mjs'
import { COMMAND_TIMEOUT_MS, CommandValue, SIGNING_CONFIG_REGEXP, configFileError, execFailure, filteredPathInfo, headerLines, linkChainError, onceLog, resolveCommand, runCommand, runFile, signReply, signingConfigFrom } from './values.mjs'
import { receivePackRefusal } from './receive-pack.mjs'
import { ReplacedError, ensureDirAt, removeAt, replaceAt, replaceWith } from './replace.mjs'
import { copyRegularFiles } from './fsutil.mjs'
import { prepareZdotdir, removeStaleZdotdirs } from './zdotdir.mjs'
import { removeStaleSignSocks, signSockPath } from './signsock.mjs'
import { prepareAquaRoot } from './aqua.mjs'
import { appendProfileRules, assertNewSandbox, markerRules, noTtyRules, oauthCallbackRules, ptyRules } from './profile.mjs'
import { TermFilter, escapeControls, escapeNewlines, setConsoleSink } from './term-filter.mjs'
import { Relay, checkTerminal, copyTermios, countStderr, isForeground, isForegroundAsync, loadNative, mayWriteTerminal, nativePath, nonPtyPlan, openPty, ptyStdio, readSize, readTostop, sameTerminal, setOutputOnly } from './pty.mjs'
import { PtyJob, processStopped } from './pty-job.mjs'
import { SuspendControl, SuspendModes } from './suspend-modes.mjs'
import { claudeArgs, envOf, sandboxSettings, systemPrompt } from './claude-args.mjs'
import { sandboxClaudeJson } from './claude-json.mjs'
import { HangupWatch, WHY_SIGHUP, passHup, pollsTerminal } from './hangup.mjs'
import { LockTimeoutError } from './lock.mjs'
import { processStart } from './lock-owner.mjs'
import { withClaudeDirLock as withClaudeDirLockAt } from './claude-dir-lock.mjs'
import { Reaper } from './reaper.mjs'
import { exitBySignal, holdSignals } from './signals.mjs'
import { isUnder, sandboxMemorySources, slugOf } from './memory-source.mjs'
import { COMPILED, SRC_DIR } from './src-dir.mjs'
import { LINUX } from './platform.mjs'
import { nulEnded, sendCommand, serveSigning, signalSender } from './linux-channel.mjs'
import { linuxFilesystem } from './linux-fs.mjs'
import { RG, directoryFds, linuxHelpers, makeTmpDir, removeStaleTmpDirs, startProblem } from './linux-start.mjs'
import { ARGS_FD, BWRAP, SHELL as LINUX_SHELL, completeCommand, tooManyMessage } from './linux-wrap.mjs'
import { readVersion } from './version.mjs'

const HOME = os.homedir()
const STATE = path.join(HOME, '.local/state/local-sandbox')
const SHARE = path.join(HOME, '.local/share/local-sandbox')
const LOG_DIR = path.join(STATE, 'log')
// Started with SIGHUP ignored (nohup sbx ...; start.sh checks it): the
// launcher takes no SIGHUP (a handler would undo nohup), the command starts
// with SIGHUP ignored (inner.sh), and a closed terminal ends nothing.
const NOHUP = process.env.SBX_NOHUP === '1'
delete process.env.SBX_NOHUP
// The signals the launcher handles: passed to the sandbox's command, and
// deferred while holding the lock (withLock).
const SIGNALS = ['SIGINT', 'SIGTERM', ...(NOHUP ? [] : ['SIGHUP']), 'SIGQUIT']
// The tokens of mcpOAuth: in denyRead (config.json), not writable from the sandbox.
const MCP_OAUTH_DIR = path.join(STATE, 'mcp-oauth')
// Work dir of replaceWith: not writable from the sandbox, same volume as SHARE.
const STATE_TMP = path.join(STATE, 'tmp')
const CLAUDE_DIR = path.join(SHARE, 'claude')
const SBX_TMP = path.join(SHARE, 'tmp')
const CACHE = path.join(SHARE, 'cache')
// The sandbox's own clones, hubs and worktrees. Git outside never runs there.
const SBX_REPOS = path.join(SHARE, 'repos/github.com')
// aqua in the sandbox (if used): its own AQUA_ROOT_DIR, and the "policy
// allow" records, of which the sandbox writes only those of its repos.
const SBX_AQUA_ROOT = path.join(SHARE, 'aqua')
const SBX_AQUA_POLICIES = path.join(SHARE, 'aqua-policies')
const SBX_AQUA_POLICIES_OWN = path.join(SBX_AQUA_POLICIES, path.dirname(SBX_REPOS))
const SIGN_MAX_BYTES = 1024 * 1024
const AUTH_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-auth-token',
  'private-token',
  'x-github-token',
]

// ---------- small helpers ----------

// The launcher log, written synchronously: a line is in the file once log()
// returns, so fatal(), a signal or an uncaught error ending the process at
// once loses none. The log only helps to find out what happened: the launcher
// runs on without it if it cannot be opened, and without a line that cannot
// be written.
const logFd = (() => {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 })
    return fs.openSync(path.join(LOG_DIR, 'launcher.log'), 'a', 0o600)
  } catch {
    return undefined
  }
})()
fs.mkdirSync(STATE_TMP, { recursive: true, mode: 0o700 })
const logLine = (args) => `${escapeControls(`${new Date().toISOString()} [${process.pid}] ${args.join(' ')}`)}\n`
// Never log tokens, header values, or the output of value commands.
function log(...args) {
  if (logFd === undefined) return
  try {
    fs.appendFileSync(logFd, logLine(args))
  } catch {
    // The line is lost: see logFd.
  }
}

// Whether the launcher may write to the terminal on fd (1 or 2) now without
// being stopped: not in the background of a terminal with tostop. Asked just
// before each write at exit, so that a job put in the background with
// `stty tostop` ends instead of being left "Stopped (tty output)".
function mayWriteFd(fd) {
  return mayWriteTerminal({
    isTTY: Boolean((fd === 1 ? process.stdout : process.stderr).isTTY),
    isForeground: () => isForeground(process.pid),
    readTostop: () => readTostop(fd),
  })
}

// A message of the launcher on stderr, a line or more. A name made in the
// sandbox (an extraWrite entry, for one) may be in it: the controls are
// escaped, so that it cannot send control sequences to the terminal.
function writeMessage(line) {
  process.stderr.write(`${escapeControls(line)}\n`)
}

// A message at exit (after the preparation of the command started): always
// in the log, and on stderr unless that would stop the launcher (mayWriteFd).
function exitMessage(line, ...logArgs) {
  log(...logArgs)
  if (mayWriteFd(2)) writeMessage(line)
  else log('not written to the terminal (the background with tostop):', line)
}

// From the end of the command (or a failure that goes to the cleanup) to the
// exit: what srt writes to the console then (its debug log with SRT_DEBUG,
// when reset() stops the proxy) goes as exitMessage does, so that a job in
// the background with `stty tostop` ends instead of being left "Stopped (tty
// output)". Before it, srt's output goes to the terminal as it is.
let exitConsoleSet = false
function exitConsole() {
  if (exitConsoleSet) return
  exitConsoleSet = true
  setConsoleSink(({ fd, line, write }) => {
    log('srt:', line)
    if (mayWriteFd(fd)) write()
    else log('not written to the terminal (the background with tostop):', line)
  })
}

// Exits at once: never call it while holding the lock (withLock), or the
// lock stays. Throw LauncherError there instead.
function fatal(msg) {
  writeMessage(`sandbox: ${msg}`)
  log('fatal:', msg)
  process.exit(1)
}

// Thrown to stop the launcher with only its message, from where fatal() must
// not be called (inside withLock). Caught outside the lock and passed to fatal().
class LauncherError extends Error {
  constructor(msg) {
    super(msg)
    this.name = 'LauncherError'
  }
}

// Thrown when SIGINT or SIGTERM came while starting, before the command: the
// launcher cleans up and ends by the signal, with no message.
class StartInterrupted extends Error {
  constructor(signal) {
    super(`got ${signal} while starting; the command is not started`)
    this.name = 'StartInterrupted'
    this.signal = signal
  }
}

function expandHome(p) {
  return expandHomeOf(p, HOME)
}

// Quote one word for a POSIX shell.
function shq(s) {
  return `'${String(s).replaceAll("'", "'\\''")}'`
}

// ---------- 1. config ----------

function parseArgs(argv) {
  const sep = argv.indexOf('--')
  const opts = sep === -1 ? argv : argv.slice(0, sep)
  const rest = sep === -1 ? [] : argv.slice(sep + 1)
  let mode
  for (const o of opts) {
    if (o === '--mode=claude') mode = 'claude'
    else if (o === '--mode=exec') mode = 'exec'
    else fatal(`unknown option: ${o}`)
  }
  if (!mode) fatal('--mode is required')
  if (mode === 'exec' && rest.length === 0) fatal('usage: sbx <command> [args...]')
  return { mode, command: rest }
}

const { mode, command } = parseArgs(process.argv.slice(2))
// history: the extraWrite entries of earlier starts, as read at start (see
// PLACES).
const { config, history: START_HISTORY } = (() => {
  try {
    const { config, userPath, history } = loadConfig({ srcDir: SRC_DIR, home: HOME, env: process.env })
    log('config', userPath)
    return { config, history }
  } catch (e) {
    fatal(e.message)
  }
})()
// Linux: what cannot be done there as on macOS is refused or told.
const HELPERS = LINUX ? linuxHelpers(SRC_DIR) : undefined
if (LINUX) {
  if ((config.extraWrite ?? []).length > 0) fatal('extraWrite is not supported on Linux. Remove it from the config')
  const pattern = config.denyRead.find((p) => /[*?[\]]/.test(p) && !fs.existsSync(expandHome(p)))
  if (pattern) fatal(`denyRead: ${pattern}: patterns are not supported on Linux. Write the path of a file or directory`)
  if (mode === 'claude' && oauthCallbackPort(config) !== null) {
    process.stderr.write('sandbox: warning: mcpOAuthCallbackPort is not supported on Linux: Claude Code in the sandbox cannot receive the OAuth redirect of MCP servers. Use mcpOAuth, or set mcpOAuthCallbackPort to null\n')
  }
}
// The one port the profile lets Claude Code listen on (MCP OAuth redirect).
const OAUTH_CALLBACK_PORT = mode === 'claude' && !LINUX ? oauthCallbackPort(config) : null
if (mode === 'claude' && !LINUX && config.mcpOAuthCallbackPort && OAUTH_CALLBACK_PORT === null) {
  log('mcpOAuthCallbackPort', `${config.mcpOAuthCallbackPort}:`, 'not opened (no writeAllow entry has keepAuthorization)')
}
// The outside repositories (outerRepos): the only places the launcher runs
// git on, and where memory is copied from.
const OUTER_REPOS = (config.outerRepos ?? []).map((r) => path.resolve(expandHome(r)))
// The version of this install directory, for the markers of sbx-ps.
const VERSION = (() => {
  try {
    return readVersion(SRC_DIR)
  } catch (e) {
    fatal(e.message)
  }
})()
const workdir = process.env.SBX_WORKDIR
if (!workdir || !path.isAbsolute(workdir)) fatal('SBX_WORKDIR is not set; run sclaude or sbx')

// The places the sandbox can write: commands run outside never come from there.
const ROOTS = writableRoots(config, HOME)
// The same and the places the extraWrite entries of earlier starts let the
// sandbox write: processes left from those starts may still write there. The
// checks at start use the history read at start; the commands that print
// values and gpg read it again on every run (readHistory), as a launcher
// started since adds its entries before starting its sandbox.
const PLACES = writablePlaces(config, HOME, START_HISTORY)
const readHistoryNow = () => readHistory(HOME)
// The environment of commands run outside. On Linux TMPDIR of this process is
// changed below, for srt only.
const OUTER_ENV = LINUX ? { ...process.env } : process.env
// Commands that print values (tokens, headers, CA certificates) run in STATE,
// which the sandbox cannot write, with a PATH without directories the sandbox
// can write.
// log: the PATH directories skipped (once per directory and reason).
const commandContext = { pathEnv: process.env.PATH, roots: PLACES, readHistory: readHistoryNow, home: HOME, cwd: STATE, env: OUTER_ENV, log: onceLog((m) => log(m)) }
const runValueCommand = (argv) => runCommand(argv, commandContext)

// aqua's preparation only when aqua is used (its root dir exists outside).
const HOST_AQUA_ROOT = process.env.AQUA_ROOT_DIR || path.join(HOME, '.local/share/aquaproj-aqua')
const USE_AQUA = fs.existsSync(HOST_AQUA_ROOT)

// Claude Code to run in the sandbox: claudePath, or claude in PATH (outside
// the places the sandbox can write).
const claudeBin = mode !== 'claude' ? undefined : (() => {
  try {
    if (config.claudePath) {
      const p = expandHome(config.claudePath)
      const err = linkChainError(p, PLACES)
      if (err) throw new Error(err)
      return p
    }
    return resolveCommand('claude', commandContext)
  } catch (e) {
    fatal(`claude: ${e.message}`)
  }
})()

function hintOf(spec, vars = {}) {
  let h = spec.hint ?? ''
  for (const [k, v] of Object.entries(vars)) h = h.replaceAll(`{${k}}`, v)
  return h
}

// Canonical org names, narrowed by SBX_ORGS. Compared case-insensitively.
const orgs = (() => {
  const all = config.github?.orgs ?? []
  const want = (process.env.SBX_ORGS || '').split(/[\s,]+/).filter(Boolean)
  if (want.length === 0) return all
  return want.map((w) => {
    const found = all.find((o) => o.toLowerCase() === w.toLowerCase())
    if (!found) fatal(`SBX_ORGS: ${w} is not in github.orgs of the config (${all.join(', ')})`)
    return found
  })
})()
const defaultOrg = orgs[0]
function listedOrg(name) {
  if (!name) return undefined
  return orgs.find((o) => o.toLowerCase() === name.toLowerCase())
}

// ---------- 2. tokens ----------

// org (lower case) -> CommandValue of github.token with {org} replaced.
const githubTokens = new Map(
  orgs.map((org) => [
    org.toLowerCase(),
    new CommandValue(config.github.token, {
      argv: config.github.token.command.map((a) => a.replaceAll('{org}', org)),
      run: runValueCommand,
      log,
      label: `the GitHub token of ${org}`,
    }),
  ]),
)

function getToken(org) {
  return githubTokens.get(org.toLowerCase())?.get() ?? Promise.resolve(undefined)
}

function tokenHint(org) {
  const h = hintOf(config.github?.token ?? {}, { org })
  return `cannot get the GitHub token of ${org}${h ? `. ${h}` : ''}`
}

for (const org of orgs) {
  if (!(await getToken(org))) fatal(tokenHint(org))
}

// ---------- 3. headers of other APIs (inject) ----------

// The user's settings.json for the Claude Code in the sandbox (see
// sandboxSettings). Read before any lock: fatal() exits without releasing it.
const settings = (() => {
  try {
    return sandboxSettings(path.join(HOME, '.claude/settings.json'))
  } catch (e) {
    fatal(e.message)
  }
})()

// The inject entries for this mode, with their targets and values.
const injects = (() => {
  const out = []
  for (const [i, e] of (config.inject ?? []).entries()) {
    if (!(e.modes ?? ['claude']).includes(mode)) continue
    // Claude Code in the sandbox takes the env of settings.json over its own
    // environment, so the proxy must use the same URL.
    const url = e.url ?? (mode === 'claude' ? envOf(settings, process.env, e.urlEnv) : process.env[e.urlEnv])
    if (!url) {
      log(`inject[${i}]: ${e.urlEnv} is not set; skipped`)
      continue
    }
    const t = injectTarget(url)
    if (t.error) fatal(`inject[${i}]: ${t.error}`)
    const value = (spec, label) => new CommandValue(spec, { run: runValueCommand, log, label: `inject[${i}] ${label}` })
    out.push({
      index: i,
      host: t.host,
      basePath: t.basePath,
      lines: e.headerLines ? { spec: e.headerLines, value: value(e.headerLines, 'headerLines') } : undefined,
      headers: (e.headers ?? []).map((h) => ({
        name: h.name,
        prefix: h.prefix ?? '',
        fixed: h.fixed,
        spec: h.value,
        value: h.value ? value(h.value, `header ${h.name}`) : undefined,
      })),
      placeholderEnv: e.placeholderEnv ?? {},
    })
  }
  return out
})()

if (mode === 'claude' && injects.length === 0) {
  fatal(
    'no inject entry for sclaude: Claude Code in the sandbox cannot reach its API without one. ' +
      'Add inject to the config (see "Credentials of other APIs" in README)',
  )
}

// The headers of an inject entry, or { error } with the hint of what failed.
async function injectHeaders(entry) {
  const headers = []
  if (entry.lines) {
    const v = await entry.lines.value.get()
    if (v === undefined) return { error: hintOf(entry.lines.spec) || `cannot get the headers of inject[${entry.index}]` }
    headers.push(...headerLines(v))
  }
  for (const h of entry.headers) {
    const v = h.fixed ?? (await h.value.get())
    if (v === undefined) return { error: hintOf(h.spec) || `cannot get ${h.name} of inject[${entry.index}]` }
    headers.push([h.name, `${h.prefix}${v}`])
  }
  return { headers }
}

for (const entry of injects) {
  const r = await injectHeaders(entry)
  if (r.error) fatal(r.error)
}

// ---------- 3b. HTTP MCP servers authenticated with OAuth (mcpOAuth) ----------

// sclaude only. The launcher authenticates outside the sandbox and the proxy
// adds the token; Claude Code in the sandbox never holds it.
const mcpTargets = mode === 'claude' ? (config.mcpOAuth ?? []).map((e) => mcpTarget(e.url)) : []
{
  const problems = startProblems({ targets: mcpTargets, injects, writeAllow: config.writeAllow, overlaps: targetsOverlap })
  if (problems.length > 0) fatal(problems.join('\n  '))
}

// Why the sandbox could reach an endpoint of an authorization server with
// any method (then it could finish OAuth itself and hold the tokens).
function endpointProblem(url) {
  const u = new URL(url)
  const host = hostOf(u.hostname)
  if ((config.writeAllow ?? []).some((w) => typeof w?.host === 'string' && hostOf(w.host) === host)) return 'is on a host in writeAllow'
  if (mcpTargets.some((t) => t.host === host && underPath(u.pathname, t.basePath))) return 'is under an mcpOAuth target'
  if (injects.some((e) => e.host === host && underPath(u.pathname, e.basePath))) return 'is under an inject target'
  return undefined
}

const mcpOAuth = new McpOAuth({
  targets: mcpTargets,
  dir: MCP_OAUTH_DIR,
  log,
  notify: (msg) => writeMessage(`sandbox: ${msg}`),
  endpointProblem,
  // xdg-open runs the browser by its name: with a PATH as for gpg.
  ...(LINUX
    ? {
        open: async (url) => {
          const { path: PATH } = filteredPathInfo(process.env.PATH, withHistory(PLACES, readHistoryNow()), commandContext.log)
          const opened = runFile('/usr/bin/xdg-open', [url], { cwd: STATE, env: { ...OUTER_ENV, PATH }, detached: true }).then((r) => r.code === 0)
          // It may run as long as the browser it started (detached: Ctrl-Z
          // and closing the terminal must not reach the browser).
          return Promise.race([opened, new Promise((resolve) => setTimeout(resolve, 3000, true))])
        },
      }
    : {}),
})
if (mcpTargets.length > 0) await mcpOAuth.init()

// ---------- 4. Claude Code config dir ----------

// Writing under SHARE: the sandbox can replace anything under CLAUDE_DIR,
// SBX_TMP, CACHE and SHARE/repos (but not SHARE and those directories
// themselves), so walk from one of them with lib/replace.mjs, never through
// a live path.
const shareOptions = { onReplaceNonDir: (p) => log('replacing a non-directory at', p) }
const shareDir = (root, rel) => ensureDirAt(root, rel, STATE_TMP, shareOptions)
const shareReplace = (root, rel, create) => replaceAt(root, rel, create, STATE_TMP, shareOptions)
const shareRemove = (root, rel) => removeAt(root, rel, STATE_TMP, shareOptions)
const shareWrite = (root, rel, content, mode = 0o600) =>
  shareReplace(root, rel, (tmp) => fs.writeFileSync(tmp, content, { mode, flag: 'wx' }))

function writeFileAtomic(dest, content, mode = 0o600) {
  replaceWith(dest, (tmp) => fs.writeFileSync(tmp, content, { mode, flag: 'wx' }), STATE_TMP)
}

// Logs the check of the terminal's late answers (Relay#confirm), made when
// the command ends or stops, and warns when the terminal did not answer in
// time: what it sends later may reach the outer shell.
function reportConfirm(result, when) {
  if (result.skipped) {
    log(`late replies (${when}): not checked: ${result.skipped}`)
    return
  }
  log(`late replies (${when}): ${result.result} in ${result.ms} ms; queries ${result.queries}, answers ${result.replies}; ${result.discarded} bytes of input dropped`)
  if (result.timedOut) exitMessage("sandbox: warning: the terminal did not answer within 1s; what you type next may include its answers to the command's output", `late replies (${when}): warned`)
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true })
}

const CLAUDE_DIR_LOCK = path.join(STATE, 'claude-dir.lock')

// The lock of the launcher's work on CLAUDE_DIR and the rest of SHARE; see
// withClaudeDirLock of claude-dir-lock.mjs. fn runs synchronously. ownStart:
// the start time of this process, from processStart.
function withClaudeDirLock(fn, ownStart) {
  return withClaudeDirLockAt(CLAUDE_DIR_LOCK, fn, {
    ownStart,
    signals: SIGNALS,
    log,
    writeStderr: (s) => process.stderr.write(escapeControls(s)),
    describeError,
  })
}

// The launcher's own reasons by their message, anything else by its stack.
function describeError(error) {
  const known = error instanceof ReplacedError || error instanceof LauncherError
  return known ? error.message : (error?.stack ?? String(error))
}

// PATH of processes run outside the sandbox with an environment we build: no
// directory the sandbox can write, so it cannot plant a command run there.
const OUTER_PATH = '/usr/bin:/bin'

// Git run outside the sandbox on a directory the sandbox can write: read no
// global/system config or attributes and never use an implicit bare repo.
const HARDENED_GIT_ENV = {
  PATH: OUTER_PATH,
  HOME,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'safe.bareRepository',
  GIT_CONFIG_VALUE_0: 'explicit',
}

// Where to copy the outside memory from, in order of preference: the first
// source with a memory is copied to each of its targets (as slugs).
async function projectMemorySources(dir) {
  if (isUnder(dir, SBX_REPOS)) {
    // Started with -C. Git never runs here.
    const { sources, skipped } = sandboxMemorySources(dir, { sbxRepos: SBX_REPOS, outerRepos: OUTER_REPOS, writableRoots: ROOTS })
    for (const { source, reason } of skipped) log('memory: skipped', escapeNewlines(source), ':', escapeNewlines(reason))
    return sources
  }
  const candidates = [dir]
  // Git runs only in the outside repositories, and only if the path has not
  // been changed (to a link into a directory the sandbox writes) since
  // start.sh resolved it.
  let real
  try {
    real = fs.realpathSync(dir)
  } catch {}
  if (OUTER_REPOS.some((root) => isUnder(dir, root)) && real === dir) {
    const r = await runFile(
      '/usr/bin/git',
      ['-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
      { cwd: STATE, env: HARDENED_GIT_ENV },
    )
    if (r.code === 0) {
      const [top, common] = r.stdout.toString().trim().split('\n')
      if (top) candidates.unshift(top)
      // Claude Code keys the memory by the main worktree: the parent of .git
      // for a normal clone, the bare hub itself (+worktrees/.bare) otherwise.
      if (common) candidates.push(path.basename(common) === '.git' ? path.dirname(common) : common)
    }
  }
  return [...new Set(candidates)].map((source) => ({ source, targets: [source] }))
}

// The extraWrite places: remove symlinks (the sandbox could point them
// anywhere) and stop on names srt would read as wider rules.
function checkExtraWrite({ atExit = false } = {}) {
  const warn = (msg) => {
    if (atExit) exitMessage(`sandbox: warning: ${msg}`, 'extraWrite:', msg)
    else {
      writeMessage(`sandbox: warning: ${msg}`)
      log('extraWrite:', msg)
    }
  }
  const problems = scanExtraWrite(config, warn)
  if (problems.length === 0) return
  const msg = `extraWrite: remove or rename these outside the sandbox:\n  ${problems.join('\n  ')}`
  if (atExit) warn(msg)
  else throw new LauncherError(msg)
}

// The extraWrite entries of earlier starts (see parseHistory). Read and
// written in the lock, so that launchers started together keep each other's.
const EXTRA_WRITE_HISTORY = historyPath(HOME)

function readExtraWriteHistory() {
  try {
    return readHistory(HOME)
  } catch (e) {
    throw new LauncherError(e.message)
  }
}

// What is used after the lock must not be in a place the history read in the
// lock (history) lets the sandbox write: a launcher started since the checks
// at start may have added entries and started its sandbox. claude is run, and
// the install directory's files (pty.node, the jar) are read, after it.
function lateHistoryErrors(history) {
  const errors = installHistoryErrors(realpathLoose(SRC_DIR), history, EXTRA_WRITE_HISTORY)
  if (claudeBin) {
    const err = linkChainError(claudeBin, withHistory(PLACES, history))
    if (err) errors.push(`claude: ${err}`)
  }
  return errors
}

// Before the sandbox starts: a start not recorded would be missed by the
// next start's check. One rename replaces the file, so a stop at any point
// leaves the old record or the new one: a missing file is read as empty.
// (writeFileAtomic moves the old file away first; the sandbox cannot write
// STATE, so that is not needed here.)
function recordExtraWriteHistory(history) {
  const next = mergeHistory(history, config)
  if (JSON.stringify(next) === JSON.stringify(history)) return
  const tmp = path.join(STATE_TMP, `extra-write-history-${process.pid}-${Date.now()}.json`)
  try {
    fs.mkdirSync(STATE_TMP, { recursive: true, mode: 0o700 })
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, EXTRA_WRITE_HISTORY)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw new LauncherError(`cannot write ${EXTRA_WRITE_HISTORY}: ${e.message}`)
  }
}

async function prepareClaudeDir() {
  const memorySources = await projectMemorySources(workdir)
  // Before the lock: the start time goes in the record of its owner.
  const ownStart = await processStart(process.pid)
  await withClaudeDirLock(() => {
    // First, before anything walks or changes the extraWrite places: a dir
    // through a symlink planted under an earlier entry may be outside.
    const history = readExtraWriteHistory()
    const historyProblems = [...historyErrors(config, history, HOME), ...lateHistoryErrors(history)]
    if (historyProblems.length > 0) throw new LauncherError(`invalid config:\n  ${historyProblems.join('\n  ')}`)
    // SHARE itself is not writable from the sandbox; what is under it is.
    fs.mkdirSync(SHARE, { recursive: true, mode: 0o700 })
    for (const d of [CLAUDE_DIR, SBX_TMP, CACHE, SBX_REPOS]) shareDir(SHARE, path.relative(SHARE, d))
    // Read-only views of the user's Claude Code settings.
    for (const item of config.claudeReadable) {
      const target = path.join(HOME, '.claude', item)
      if (!fs.existsSync(target)) {
        shareRemove(CLAUDE_DIR, item)
        continue
      }
      shareReplace(CLAUDE_DIR, item, (tmp) => fs.symlinkSync(target, tmp))
    }
    // settings.json: a copy without the deny rules meant for outside (they
    // keep the outside Claude Code out of the directories the sandbox writes).
    shareWrite(CLAUDE_DIR, 'settings.json', JSON.stringify(settings, null, 2))
    // .claude.json: see sandboxClaudeJson.
    // The sandbox can replace its copy with a FIFO, a device or a symlink:
    // open without following links or blocking, and read only a regular file
    // of a sane size.
    const readJson = (f) => {
      let fd
      try {
        fd = fs.openSync(f, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
        const st = fs.fstatSync(fd)
        if (!st.isFile() || st.size > 64 * 1024 * 1024) return {}
        const v = JSON.parse(fs.readFileSync(fd, 'utf8'))
        return v && typeof v === 'object' ? v : {}
      } catch {
        return {}
      } finally {
        if (fd !== undefined) fs.closeSync(fd)
      }
    }
    const src = readJson(path.join(HOME, '.claude.json'))
    const prev = readJson(path.join(CLAUDE_DIR, '.claude.json'))
    const out = sandboxClaudeJson({
      src,
      prev,
      keys: config.claudeJsonKeys,
      trustSandboxRepos: config.trustSandboxRepos,
      sandboxRepos: SBX_REPOS,
      log,
    })
    shareWrite(CLAUDE_DIR, '.claude.json', JSON.stringify(out, null, 2))
    // mcpOAuth: drop the tokens Claude Code in the sandbox got for those
    // servers before, and its "needs authentication" records (keyed by server
    // name, so all of them), or it may not connect to them.
    if (mcpTargets.length > 0) {
      const credFile = path.join(CLAUDE_DIR, '.credentials.json')
      const { cred, removed } = withoutTargetTokens(readJson(credFile), (host, p) => mcpOAuth.target(host, p) !== undefined)
      if (removed > 0) {
        shareWrite(CLAUDE_DIR, '.credentials.json', JSON.stringify(cred))
        log('removed', removed, 'mcpOAuth tokens from the sandbox\'s .credentials.json')
      }
      shareRemove(CLAUDE_DIR, 'mcp-needs-auth-cache.json')
    }
    // Session records stay; only the memory is replaced by the outside copy.
    shareDir(CLAUDE_DIR, 'projects')
    for (const { source, targets } of memorySources) {
      const mem = path.join(HOME, '.claude/projects', slugOf(source), 'memory')
      if (!fs.existsSync(mem)) continue
      for (const target of targets) {
        shareReplace(CLAUDE_DIR, `projects/${slugOf(target)}/memory`, (tmp) => copyRegularFiles(mem, tmp))
      }
      log('copied memory from', mem)
      break
    }
    // aqua's "policy allow" records: the sandbox has its own AQUA_ROOT_DIR, so
    // copy the outside records, or aqua refuses the local registries of the
    // global config. The records of the sandbox's repos are kept.
    if (USE_AQUA) {
      prepareAquaRoot({
        share: SHARE,
        sbxAquaRoot: SBX_AQUA_ROOT,
        cacheAquaRoot: path.join(CACHE, 'aqua'),
        policiesDir: SBX_AQUA_POLICIES,
        ownDir: SBX_AQUA_POLICIES_OWN,
        hostPolicies: path.join(HOST_AQUA_ROOT, 'policies'),
        workDir: STATE_TMP,
        log,
      })
    }
    checkExtraWrite()
    recordExtraWriteHistory(history)
  }, ownStart)
}

// Files the launcher writes that the sandbox must not change.
function prepareStateFiles(sandboxPath, sandboxEnv) {
  const gh = path.join(STATE, 'gh')
  fs.mkdirSync(gh, { recursive: true, mode: 0o700 })
  const exports = Object.entries({ ...sandboxEnv, PATH: sandboxPath })
    .map(([k, v]) => `export ${k}=${shq(v)}`)
    .join('\n')
  const rc = `# written by local-sandbox; not ~/.zshrc\n${exports}\n`
  // One directory per launcher (see zdotdir.mjs). The shared .zshenv and
  // .zshrc of older versions are left: their sandboxes may still read them.
  const zdotParent = path.join(STATE, 'zdotdir')
  removeStaleZdotdirs({ parent: zdotParent, log })
  const zdot = prepareZdotdir({ parent: zdotParent, pid: process.pid, rc })
  if (!fs.existsSync(path.join(gh, 'config.yml'))) writeFileAtomic(path.join(gh, 'config.yml'), '', 0o644)
  if (!fs.existsSync(path.join(STATE, 'npmrc'))) writeFileAtomic(path.join(STATE, 'npmrc'), '', 0o644)
  // The guide to the sandbox's repos for Claude Code (--append-system-prompt-file).
  const systemPromptFile = path.join(STATE, 'system-prompt.md')
  writeFileAtomic(systemPromptFile, `${systemPrompt(SBX_REPOS, config.claudeSystemPrompt)}\n`, 0o644)
  return { zdot, gh, npmrc: path.join(STATE, 'npmrc'), systemPromptFile }
}

// The marker files of sbx-ps (see markerRules). Seatbelt matches real paths,
// so the directory is resolved.
function prepareMarkers() {
  const dir = path.join(STATE, 'marker')
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
  const real = fs.realpathSync(dir)
  for (const name of ['probe', 'local-sandbox', VERSION]) {
    const f = path.join(real, name)
    if (!fs.existsSync(f)) writeFileAtomic(f, '', 0o644)
  }
  return real
}

// ---------- filterRequest ----------

const allow = (extra = {}) => ({ action: 'allow', ...extra })
const deny = (reason, status = 403) => ({ action: 'deny', reason: `local-sandbox: ${reason}`, status })
const READ_METHODS = new Set(['GET', 'HEAD'])

// Under `prefix` at a path-segment boundary.
function underPath(p, prefix) {
  if (prefix === '/' || prefix === '') return true
  const pre = prefix.replace(/\/+$/, '')
  return p === pre || p.startsWith(`${pre}/`)
}

function rawPathOf(request, info) {
  const t = info?.requestTarget ?? new URL(request.url).pathname
  const q = t.indexOf('?')
  return q === -1 ? t : t.slice(0, q)
}

function tokenMissing(org) {
  return deny(tokenHint(org), 401)
}

async function filterGitHubWeb(request, info, method, rawPath) {
  const segs = rawPath.split('/')
  const owner = segs[1]
  const isGit =
    (method === 'POST' && /^\/[^/]+\/[^/]+\/git-(upload|receive)-pack$/.test(rawPath)) ||
    READ_METHODS.has(method)
  if (!isGit) return deny(`${method} to github.com is not allowed; use api.github.com`)
  const url = new URL(request.url)
  const isPush =
    rawPath.endsWith('/git-receive-pack') ||
    (rawPath.endsWith('/info/refs') && url.searchParams.get('service') === 'git-receive-pack')
  const org = listedOrg(owner)
  if (!org) {
    if (isPush) return deny(`pushing to ${owner} is not allowed (orgs: ${orgs.join(', ')})`)
    return allow({ removeHeaders: AUTH_HEADERS })
  }
  if (method === 'POST' && rawPath.endsWith('/git-receive-pack')) {
    const refusal = await receivePackRefusal(request)
    if (refusal) return deny(refusal)
  }
  const token = await getToken(org)
  if (!token) return tokenMissing(org)
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
  return allow({ removeHeaders: AUTH_HEADERS, setHeaders: [['Authorization', `Basic ${basic}`]] })
}

const API_WRITE_DENY = [
  ['PUT', /^\/repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/merge$/],
  ['POST', /^\/repos\/[^/]+\/[^/]+\/merges$/],
  ['POST', /^\/repos\/[^/]+\/[^/]+\/merge-upstream$/],
  ['*', /^\/repos\/[^/]+\/[^/]+\/git\/refs(\/|$)/],
  ['PUT', /^\/repos\/[^/]+\/[^/]+\/contents(\/|$)/],
  ['DELETE', /^\/repos\/[^/]+\/[^/]+\/contents(\/|$)/],
]
const OWNERLESS_WRITE_ALLOW = [/^\/graphql$/]

async function filterGitHubApi(request, info, method, rawPath) {
  const read = READ_METHODS.has(method)
  // No organizations: read without a token, write nothing.
  if (orgs.length === 0) {
    return read ? allow({ removeHeaders: AUTH_HEADERS }) : deny(`${method} to GitHub is not allowed (github.orgs is empty)`)
  }
  if (!read && (rawPath.includes('%') || rawPath.slice(1).includes('//'))) {
    return deny('this path spelling is not allowed for writes')
  }
  const p = rawPath.toLowerCase().replace(/\/+$/, '') || '/'
  let org
  const m = /^\/(repos|orgs)\/([^/]+)(\/|$)/.exec(p)
  if (m) {
    if (!read) {
      for (const [meth, re] of API_WRITE_DENY) {
        if ((meth === '*' || meth === method) && re.test(p)) {
          return deny(`${method} ${p} is not allowed in the sandbox (merge and direct ref/content updates are done outside)`)
        }
      }
    }
    org = listedOrg(m[2])
    if (!org) {
      if (!read) return allow({ removeHeaders: AUTH_HEADERS })
      org = defaultOrg
    }
  } else {
    if (!read && !OWNERLESS_WRITE_ALLOW.some((re) => re.test(p))) {
      return deny(`${method} ${p} is not allowed in the sandbox`)
    }
    const auth = request.headers.get('authorization') ?? ''
    const mark = /^(?:token|bearer)\s+sbx-org-(\S+)$/i.exec(auth.trim())
    if (mark) {
      org = listedOrg(mark[1])
      if (!org) return allow({ removeHeaders: AUTH_HEADERS })
    } else {
      org = defaultOrg
    }
  }
  const token = await getToken(org)
  if (!token) return tokenMissing(org)
  return allow({ removeHeaders: AUTH_HEADERS, setHeaders: [['Authorization', `token ${token}`]] })
}

function filterOther(host, method, rawPath) {
  for (const w of config.writeAllow ?? []) {
    if (w.host.toLowerCase() === host && underPath(rawPath, w.path)) {
      return allow({
        removeHeaders: w.keepAuthorization ? AUTH_HEADERS.filter((h) => h !== 'authorization') : AUTH_HEADERS,
      })
    }
  }
  if (READ_METHODS.has(method)) return allow({ removeHeaders: AUTH_HEADERS })
  return deny(`${method} to ${host} is not allowed (add it to writeAllow in config.json)`)
}

// Any method. Not 401 when there is no token: Claude Code in the sandbox
// would start OAuth of its own.
async function filterMcpOAuth(t, method, rawPath) {
  if (!READ_METHODS.has(method) && (rawPath.includes('%') || rawPath.slice(1).includes('//'))) {
    return deny('this path spelling is not allowed for writes')
  }
  const r = await mcpOAuth.accessToken(t)
  if (r.error) return deny(r.error, 503)
  return allow({
    removeHeaders: AUTH_HEADERS,
    setHeaders: [['Authorization', `Bearer ${r.token}`]],
    onResponse: (status) => {
      if (status === 401) mcpOAuth.markRevoked(t, r.token)
    },
  })
}

async function filterRequest(request, info) {
  const url = new URL(request.url)
  const host = url.hostname.toLowerCase()
  const method = request.method.toUpperCase()
  const rawPath = rawPathOf(request, info)
  let decision
  if (info?.unshownBody && (await info.unshownBody())) {
    decision = deny(`a body on ${method} is not allowed`)
  } else if (!READ_METHODS.has(method) && mcpOAuth.authEndpointWrite(host, rawPath)) {
    // The sandbox must not get tokens of its own for the mcpOAuth servers.
    decision = deny(`${method} to the authorization server of an mcpOAuth server is not allowed in the sandbox`)
  } else if (info?.scheme !== 'https' || (url.port !== '' && url.port !== '443')) {
    // Never add credentials to cleartext requests, or to other ports of the
    // hosts that get them (another service may answer there).
    decision = filterOther(host, method, rawPath)
    if (decision.action === 'allow') decision.removeHeaders = AUTH_HEADERS
  } else if (injects.some((e) => host === e.host && underPath(rawPath, e.basePath))) {
    // Any method. The sandbox's credentials (placeholders) are replaced.
    const entry = injects.find((e) => host === e.host && underPath(rawPath, e.basePath))
    const r = await injectHeaders(entry)
    decision = r.error ? deny(r.error, 401) : allow({ removeHeaders: AUTH_HEADERS, setHeaders: r.headers })
  } else if (mcpOAuth.target(host, rawPath)) {
    decision = await filterMcpOAuth(mcpOAuth.target(host, rawPath), method, rawPath)
  } else if (host === 'github.com') {
    decision = await filterGitHubWeb(request, info, method, rawPath)
  } else if (host === 'api.github.com' || host === 'uploads.github.com') {
    decision = await filterGitHubApi(request, info, method, rawPath)
  } else {
    decision = filterOther(host, method, rawPath)
  }
  if (decision.action === 'deny') log('deny', method, host, rawPath.slice(0, 200), '-', decision.reason)
  return decision
}

// ---------- 6. signing socket ----------

// The signing key and gpg program, read once from the git config outside as
// git reads it outside a repository: the system file, the XDG file,
// ~/.gitconfig, and their includes. No file the sandbox can write may be read
// (git may open a file more than once, so its contents do not matter).
const signing = await (async () => {
  const env = { ...OUTER_ENV, GIT_CEILING_DIRECTORIES: path.dirname(STATE) }
  // No repository, and not only the file of GIT_CONFIG (git commit ignores it).
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CONFIG']) delete env[k]
  const git = '/usr/bin/git'
  const r = await runFile(git, ['config', '-z', '--show-origin', '--show-scope', '--get-regexp', SIGNING_CONFIG_REGEXP], {
    cwd: STATE,
    env,
    timeout: COMMAND_TIMEOUT_MS,
  })
  const code = typeof r.err?.code === 'number' || !r.err ? r.code : undefined
  if (code !== 0 && code !== 1) {
    let reason
    if (r.err?.killed && r.err.signal && r.err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reason = `${git} did not finish in ${COMMAND_TIMEOUT_MS / 1000} seconds`
    else reason = r.stderr.toString().split('\n')[0] || execFailure(r.err, git) || `${git} exited ${r.code}`
    return { error: `reading your git config failed: ${reason}` }
  }
  return signingConfigFrom({ code, stdout: r.stdout.toString() }, { env, home: HOME, cwd: STATE, check: (p) => configFileError(p, PLACES) })
})()
if (signing.error) log('sign:', signing.error)
// A path of its own for each start (see signsock.mjs).
const signSock = signSockPath({ dir: STATE, pid: process.pid })

// Signs a commit or a tag. Resolves to the answer for lib/gpg-sign.
async function signPayload(payload) {
  const failed = (why) => ({ code: 1, stderr: Buffer.from(`local-sandbox: ${why}\n`).toString('base64') })
  const head = payload.subarray(0, 80).toString('latin1')
  if (!/^(tree|object) ([0-9a-f]{40}|[0-9a-f]{64})\n/.test(head)) {
    log('sign: refused a payload that is not a commit or tag')
    return failed('only commits and tags are signed')
  }
  if (signing.error) {
    log('sign:', signing.error)
    return failed(signing.error)
  }
  // Found and checked on every request, as the commands that print values:
  // gpg never comes from a place the sandbox can write.
  // gpg is looked up in the PATH it runs with. The history is read again
  // for each request, as for those commands.
  let gpg
  let filtered
  try {
    const places = withHistory(PLACES, readHistoryNow())
    filtered = filteredPathInfo(process.env.PATH, places, commandContext.log)
    gpg = resolveCommand(signing.gpgProgram, { ...commandContext, roots: places, filtered })
  } catch (e) {
    log('sign: gpg:', e.message)
    return failed(`gpg: ${e.message}`)
  }
  const env = { ...OUTER_ENV, PATH: filtered.path }
  // In pty mode the launcher reads the terminal for the sandbox: a passphrase
  // typed there would go to it in part. Without GPG_TTY no prompt appears there.
  if (LINUX && ptyMode) delete env.GPG_TTY
  const r = await runFile(gpg, ['--status-fd=2', '-bsau', signing.signingKey], {
    cwd: STATE,
    input: payload,
    env,
  })
  // gpg ended without reading all of the payload (a missing key, for one):
  // its own exit code and stderr say why.
  if (r.stdinError) log('sign: gpg: stdin:', r.stdinError.code ?? r.stdinError.message)
  // gpg could not start, was killed, or was stopped: say why, after what
  // gpg printed, if anything.
  const failure = execFailure(r.err, gpg)
  if (failure) {
    log('sign: gpg:', failure)
  } else {
    log('sign: gpg exited', r.code)
  }
  return signReply(r, failure)
}

function startSignServer() {
  removeStaleSignSocks({ dir: STATE, log })
  rmrf(signSock)
  // allowHalfOpen: the client half-closes after sending; the reply follows.
  const server = net.createServer({ allowHalfOpen: true }, (conn) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    conn.on('data', (d) => {
      size += d.length
      if (size > SIGN_MAX_BYTES) {
        tooLarge = true
        conn.destroy()
        return
      }
      chunks.push(d)
    })
    conn.on('error', () => {})
    conn.on('end', async () => {
      if (tooLarge) return
      const reply = (o) => conn.end(JSON.stringify(o))
      const payload = Buffer.concat(chunks)
      reply(await signPayload(payload))
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(signSock, () => {
      fs.chmodSync(signSock, 0o600)
      resolve(server)
    })
  })
}

// ---------- 5. + 7. start the sandbox and run ----------

const sandboxEnv = {
  CLAUDE_CONFIG_DIR: CLAUDE_DIR,
  // Claude Code keeps its temporary files (the Bash tool's, for one) in
  // /tmp/claude-<uid> by default, which the sandbox cannot write. It reads
  // CLAUDE_CODE_TMPDIR, not TMPDIR.
  CLAUDE_CODE_TMPDIR: SBX_TMP,
  // GOPATH holds the checksum DB cache (pkg/sumdb) and `go install` (bin).
  GOPATH: path.join(CACHE, 'go'),
  GOMODCACHE: path.join(CACHE, 'go/mod'),
  GOCACHE: path.join(CACHE, 'go/build'),
  npm_config_cache: path.join(CACHE, 'npm'),
  // CLIs that cache under ~/.cache (gh's Sigstore TUF root, for one).
  XDG_CACHE_HOME: path.join(CACHE, 'xdg'),
  // cosign (aqua's verification of packages such as wt) keeps the Sigstore
  // TUF root in ~/.sigstore by default, which the sandbox cannot write.
  TUF_ROOT: path.join(CACHE, 'sigstore'),
  ...(USE_AQUA
    ? {
        AQUA_ROOT_DIR: SBX_AQUA_ROOT,
        // aqua would stat the ghtkn config, which the sandbox cannot read.
        AQUA_GHTKN_ENABLED: 'false',
      }
    : {}),
  GH_NO_UPDATE_NOTIFIER: '1',
  ANTHROPIC_CUSTOM_HEADERS: '',
  // On Linux inner-session sets SBX_SIGN_ADDR.
  ...(LINUX ? {} : { SBX_SIGN_SOCK: signSock }),
  SBX_ORGS_RESOLVED: orgs.join(','),
  SBX_DEFAULT_ORG: defaultOrg ?? '',
  LOCAL_SANDBOX: '1',
  SBX_REPOS,
  // inject's placeholders (not secrets: Claude Code refuses to start without
  // a credential). The proxy replaces them with the real values.
  ...Object.assign({}, ...injects.map((e) => e.placeholderEnv)),
  // The one port the profile lets Claude Code listen on (MCP OAuth redirect).
  ...(OAUTH_CALLBACK_PORT ? { MCP_OAUTH_CALLBACK_PORT: String(OAUTH_CALLBACK_PORT) } : {}),
}
const hostPath = (process.env.PATH ?? '').split(':').filter((d) => d && d !== path.join(HOME, '.local/bin'))
const sandboxPath = [path.join(SRC_DIR, 'lib'), ...(USE_AQUA ? [path.join(SBX_AQUA_ROOT, 'bin')] : []), path.join(CACHE, 'go/bin'), ...hostPath].join(':')

if (LINUX) {
  const problem = startProblem(HELPERS)
  if (problem) fatal(problem)
}
try {
  await prepareClaudeDir()
} catch (e) {
  // Thrown out of withLock, which has removed the lock (or not taken it).
  if (e instanceof LockTimeoutError || e instanceof ReplacedError || e instanceof LauncherError) fatal(e.message)
  throw e
}
const stateFiles = prepareStateFiles(sandboxPath, sandboxEnv)
const markerDir = LINUX ? undefined : prepareMarkers()
const signServer = LINUX ? undefined : await startSignServer()

const extraWrite = extraWriteRules(config)

// The directories the sandbox writes.
const WRITE_DIRS = [
  CLAUDE_DIR,
  SBX_TMP,
  CACHE,
  ...(USE_AQUA ? [SBX_AQUA_ROOT, SBX_AQUA_POLICIES_OWN] : []),
  path.dirname(SBX_REPOS),
]

// The sandbox never gets the user's terminal. Started interactively (stdin
// and stdout are terminals, in the foreground), it gets a pty of its own
// relaying keys and output (pty mode, see pty.mjs). Otherwise each of stdout
// and stderr that is a terminal gets an output pty, relaying output only,
// and stdin that is a terminal gets /dev/null.
const ptyMode = Boolean(process.stdin.isTTY && process.stdout.isTTY) && isForeground(process.pid)
const ttyOf = (stream, fd) => ({ isTTY: Boolean(stream.isTTY), rdev: stream.isTTY ? fs.fstatSync(fd).rdev : undefined })
const plan = ptyMode ? undefined : nonPtyPlan({ stdin: ttyOf(process.stdin, 0), stdout: ttyOf(process.stdout, 1), stderr: ttyOf(process.stderr, 2) })
// The launcher's descriptors that are terminals, checked when the terminal
// may be gone (hangup.mjs).
const POLL_TERMINAL_MS = 5000
const terminalFds = Object.fromEntries(
  [process.stdin, process.stdout, process.stderr].flatMap((stream, fd) => (stream.isTTY ? [[fd, fd]] : [])),
)
// Once the terminal is gone, writing it fails (EIO). Without a listener the
// process dies (Bun and node), and the exit below would stop half way.
for (const stream of [process.stdout, process.stderr]) stream.on('error', (e) => log('terminal output:', e.message))

// Linux: hidden besides denyRead. The desktop's keyring, and the startup files
// of bash, which would change the sandbox's PATH.
const LINUX_HIDDEN = ['~/.local/share/keyrings', '~/.bashrc', '~/.bash_profile', '~/.bash_login', '~/.profile']
// Linux: hidden where they exist. Files and sockets of the login session, and
// removable disks.
const LINUX_HIDDEN_DIRS = ['/run/user', '/media']
const CLAUDE_READABLE = config.claudeReadable.map((i) => path.join(HOME, '.claude', i))
// Made now, when the files the launcher writes for the sandbox are there.
const linuxFs = (() => {
  if (!LINUX) return undefined
  try {
    return linuxFilesystem({
      home: HOME,
      hidden: [...config.denyRead, ...LINUX_HIDDEN].map(expandHome),
      optional: LINUX_HIDDEN_DIRS,
      readable: CLAUDE_READABLE,
      writable: WRITE_DIRS,
    })
  } catch (e) {
    rmrf(stateFiles.zdot)
    fatal(e.message)
  }
})()

const sandboxConfig = {
  // srt looks for its jar next to its own module, which the executable does
  // not have on disk. Without this it runs `npm root -g` outside the sandbox
  // with the user's PATH, and JVMs in the sandbox do not use the proxy.
  ...(COMPILED ? { javaAgentJarPath: path.join(SRC_DIR, 'lib/srt-proxy-agent.jar') } : {}),
  // Programs need ioctl on their terminals (raw mode, the window size).
  allowPty: ptyMode || plan.ptys.length > 0,
  network: {
    allowedDomains: [...new Set([...config.allowedDomains, ...injects.map((e) => e.host), ...mcpTargets.map((t) => t.host)])],
    deniedDomains: [],
    filterRequest,
    refuseOpaqueTunnels: true,
    // srt adds the file of NODE_EXTRA_CA_CERTS (caCerts) to the sandbox's trust
    // bundle by itself. Giving it as extraCaCertPaths too would add it twice,
    // and the curl of macOS fails on a bundle with a duplicate.
    tlsTerminate: {},
    allowUnixSockets: LINUX ? [] : [signSock],
  },
  filesystem: LINUX
    ? { denyRead: linuxFs.denyRead, allowRead: linuxFs.allowRead, allowWrite: linuxFs.allowWrite, denyWrite: [] }
    : {
        denyRead: config.denyRead.map(expandHome),
        allowRead: CLAUDE_READABLE,
        allowWrite: [...extraWrite.allow, ...WRITE_DIRS.map((d) => `${d}/**/*`)],
        // No dotfiles (.git, .claude, .envrc...) in the extraWrite places.
        denyWrite: extraWrite.deny,
      },
  ...(LINUX
    ? {
        bwrapPath: BWRAP,
        socatPath: HELPERS.socatSession,
        ripgrep: { command: RG },
        seccomp: { applyPath: HELPERS.applySeccomp },
      }
    : {}),
}

let exitCode = 1
// SIGINT and SIGTERM from the end of srt's start to the launcher's handlers
// (holdSignals), and the one that stopped the start (StartInterrupted).
let hold
let interruptedBy
let pty
let relay
// Whether what is written to stderr is counted by the relay (the same terminal).
let stderrCounted = false
// In pty mode: the session leader of the pty (lib/pty-session.c, built into
// the archive) and the job control of the command (pty-job.mjs).
const PTY_SESSION = path.join(SRC_DIR, 'libexec/pty-session')
let job
// Without pty mode: the output ptys ({ fd, slave, path, relay, filter }).
const outPtys = []
// The command leads a process group of its own (spawned detached).
let childPid
let childExit
let reaper
let reapWarning
let reaping
let commandEnded = false
// Linux: signals the command in the sandbox (see linux-channel.mjs). SIGKILL
// ends the whole sandbox, whatever inner-session does.
let sendSignal
const sendLinux = (sig) => {
  if (sig !== 'SIGKILL') return sendSignal?.(sig)
  if (childPid === undefined || commandEnded) return
  try {
    process.kill(childPid, 'SIGKILL')
  } catch {}
}
// Without pty mode: the work on Ctrl-Z and fg (suspend-modes.mjs).
let suspend
const killGroup = (sig) => {
  // After the command ended the group id may belong to another group.
  if (childPid === undefined || commandEnded) return
  // The command goes on: a stop being prepared does not stop the launcher.
  if (sig === 'SIGCONT') suspend?.continued()
  if (LINUX) {
    sendLinux(sig)
    return
  }
  try {
    process.kill(-childPid, sig)
  } catch {}
}
// Linux: the directory of srt's files (see makeTmpDir).
let srtTmp
// Linux: what outer-session runs: bubblewrap with inner-session in the sandbox,
// which gets the command from the launcher (sendCommand).
async function linuxCommand() {
  const run = [HELPERS.innerSession, ptyMode ? 'pty' : 'nopty'].map(shq).join(' ')
  let wrapped
  try {
    wrapped = await SandboxManager.wrapWithSandbox(run, LINUX_SHELL)
  } catch (e) {
    if (e.code === 'too_many_arguments') throw new Error(tooManyMessage(linuxFs.entries))
    throw e
  }
  return completeCommand(wrapped, { applyPath: HELPERS.applySeccomp, filesystem: linuxFs, workdir, pty: ptyMode })
}
// Ends the command when the terminal is gone (see hangup.mjs). None when
// the launcher has no terminal, or for nohup.
const hangup =
  NOHUP || Object.keys(terminalFds).length === 0
    ? undefined
    : new HangupWatch({
        probe: () => checkTerminal(terminalFds),
        // In pty mode the command's group is pty-session's child's, not
        // childPid's. job.signal sends SIGCONT after it too: a command
        // stopped by Ctrl-Z gets the signal.
        kill: (sig) => (job ? job.signal(sig) : killGroup(sig)),
        log,
      })
// The processes of this sandbox, including the ones that left the command's
// group, are ended by the cleanup process (reaper.pl). The warning, if any,
// is shown after the relays restore the terminal. Once only: afterwards the
// group id may belong to another process group.
// On Linux the kernel ends them all with outer-session, and outer-session
// ends after them.
const reap = () => {
  reaping ??= (async () => {
    if (LINUX) {
      if (childPid === undefined || commandEnded) return
      sendLinux('SIGKILL')
      await Promise.race([childExit, new Promise((resolve) => setTimeout(resolve, 3000))])
      return
    }
    // In pty mode the command's group, and pty-session's (childPid).
    job?.killAll()
    if (pty && childPid !== undefined) {
      try {
        process.kill(-childPid, 'SIGKILL')
      } catch {}
    }
    if (reaper) reapWarning = await reaper.reap()
  })()
  return reaping
}
try {
  // In the try: a failure here also stops the signing server and the proxy.
  if (ptyMode) {
    const native = loadNative(COMPILED ? path.join(SRC_DIR, 'lib/pty.node') : nativePath(SRC_DIR))
    pty = openPty(native, { cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 })
    copyTermios(pty.slave)
    // The check of the terminal's late answers (late-reply.mjs) needs stdin
    // and stdout on the same terminal: the answer to the launcher's query
    // would go to the input of the other one.
    const lateReplies = sameTerminal(0, 1)
    if (!lateReplies) log('pty: stdin and stdout are different terminals; the late answers of the terminal are not checked')
    relay = new Relay({ native, master: pty.master, input: process.stdin, output: process.stdout, onTerminalLost: (why) => hangup?.check({ why }), log, lateReplies })
  } else if (plan.ptys.length > 0) {
    const native = loadNative(COMPILED ? path.join(SRC_DIR, 'lib/pty.node') : nativePath(SRC_DIR))
    for (const { fd } of plan.ptys) {
      const output = fd === 1 ? process.stdout : process.stderr
      const size = { columns: output.columns || 80, rows: output.rows || 24 }
      const p = openPty(native, { cols: size.columns, rows: size.rows, mode: 'w' })
      // Pushed first: the finally below closes it even if stty fails.
      const o = { fd, slave: p.slave, path: p.path }
      outPtys.push(o)
      // The output pty is the controlling terminal of no process: the kernel
      // sends no SIGWINCH when it is resized. The filter keeps the command
      // from making the terminal answer into the outer shell's input (see
      // term-filter.mjs).
      o.filter = new TermFilter()
      o.relay = new Relay({
        native,
        master: p.master,
        output,
        size,
        filter: o.filter,
        onResize: () => killGroup('SIGWINCH'),
        onTerminalLost: (why) => hangup?.check({ why }),
        log,
        mayWriteRestore: () => mayWriteFd(fd),
      })
      setOutputOnly(p.slave)
    }
  }
  if (LINUX) {
    const dirs = directoryFds()
    if (dirs.length > 0) throw new Error(`${dirs.map((fd) => ['stdin', 'stdout', 'stderr'][fd]).join(', ')} must not be a directory`)
    for (const [what, p] of [['the current directory', workdir], ['the install directory', SRC_DIR]]) {
      if (!linuxFs.visible(p)) throw new Error(`${what}, ${p}, is hidden from the sandbox (denyRead, /run/user and /media)`)
    }
    for (const w of linuxFs.warnings) {
      writeMessage(`sandbox: warning: ${w}`)
      log('filesystem:', w)
    }
    removeStaleTmpDirs({ log })
    srtTmp = makeTmpDir()
    // srt makes its files there.
    process.env.TMPDIR = srtTmp
  }
  const listeners = new Map(['SIGINT', 'SIGTERM'].map((sig) => [sig, process.listeners(sig)]))
  await SandboxManager.initialize(sandboxConfig)
  // srt stops its proxy on these signals, but the command may handle them and
  // go on. The launcher stops the proxy when the command has ended. Until the
  // launcher's own handlers below, a signal stops the start instead.
  hold = holdSignals(['SIGINT', 'SIGTERM'], { replacing: listeners })
  // srt sets TMPDIR of the wrapped command from this.
  process.env.CLAUDE_CODE_TMPDIR = SBX_TMP

  const inner = mode === 'claude' ? [claudeBin, ...claudeArgs(command, SBX_REPOS, stateFiles.systemPromptFile)] : command
  const innerArgv = ['/bin/bash', path.join(SRC_DIR, 'lib/inner.sh'), ...inner]
  const bwrap = LINUX ? await linuxCommand() : undefined
  const wrapped = LINUX ? undefined : appendProfileRules(
    await SandboxManager.wrapWithSandbox(innerArgv.map(shq).join(' '), 'bash'),
    [
      ...markerRules(markerDir, VERSION),
      ...(pty ? ptyRules(pty.path) : outPtys.length > 0 ? ptyRules(outPtys.map((o) => o.path)) : noTtyRules()),
      ...(OAUTH_CALLBACK_PORT ? oauthCallbackRules(OAUTH_CALLBACK_PORT) : []),
    ],
    { pty: sandboxConfig.allowPty },
  )
  // reaper.pl's kill(-1) must run in a sandbox of its own.
  if (!LINUX) assertNewSandbox(wrapped)

  // Defaults first, then setEnv: env and the launcher's own variables below win.
  // ghq clones into <GHQ_ROOT>/github.com/<owner>/<repo>, the sandbox's repos.
  // Not in sandboxEnv, which the zsh startup files export again, so that
  // setEnv and env can override it.
  const childEnv = {
    GHQ_ROOT: path.dirname(SBX_REPOS),
    ...Object.fromEntries(Object.entries(config.setEnv ?? {}).map(([k, v]) => [k, v.replaceAll('{SBX_REPOS}', SBX_REPOS)])),
  }
  for (const k of [...config.env, ...(mode === 'claude' ? config.claudeEnv : [])]) {
    if (process.env[k] !== undefined) childEnv[k] = process.env[k]
  }
  Object.assign(childEnv, sandboxEnv, {
    // The bash below runs srt's command outside the sandbox, and srt calls
    // `env` without a path. The sandbox gets its PATH from inner.sh.
    PATH: OUTER_PATH,
    SBX_PATH: sandboxPath,
    SHELL: LINUX && !fs.existsSync('/bin/zsh') ? LINUX_SHELL : '/bin/zsh',
    ZDOTDIR: stateFiles.zdot,
    GH_CONFIG_DIR: stateFiles.gh,
    NPM_CONFIG_USERCONFIG: stateFiles.npmrc,
    SBX_SRC_DIR: SRC_DIR,
    // For sbx-ps, when it cannot search by the markers.
    SBX_VERSION: VERSION,
    // For inner.sh, which passes them to reaper.pl and unsets them. Not in
    // sandboxEnv (the zsh startup files).
    ...(LINUX ? {} : { SBX_LAUNCHER_PID: String(process.pid), SBX_MARKER: path.join(markerDir, 'local-sandbox') }),
  })
  // For inner.sh: start the command with SIGHUP ignored. After setEnv and
  // env, so that they cannot set it.
  if (NOHUP) childEnv.SBX_NOHUP = '1'
  else delete childEnv.SBX_NOHUP
  if (!ptyMode) {
    // No keys reach the sandbox: a pager would stop at the first screen.
    // After setEnv and env, so that they cannot turn it back on.
    Object.assign(childEnv, { PAGER: 'cat', GIT_PAGER: 'cat', GH_PAGER: 'cat' })
  }

  // From here to the launcher's handlers nothing awaits. srt's start ends in
  // code that often does not go back to the event loop: a signal that came
  // meanwhile reaches the handlers only now.
  await hold.settle()
  if (hold.received()) throw new StartInterrupted(hold.received())
  log('start', mode, 'orgs', orgs.join(','), 'cwd', escapeNewlines(workdir))
  // The command leads a new session and process group (detached), so that
  // the user's terminal is never its controlling terminal. In pty mode the
  // pty is (it is the command's stdin); otherwise it has none.
  // fd 3: the socket to the cleanup process.
  // In pty mode, pty-session leads the session instead, and runs the command
  // in a process group of its own, so that Ctrl-Z can stop it (a group that
  // leads the session is orphaned, and the kernel ignores Ctrl-Z there). It
  // passes fd 3 on, and tells on fd 4 when the command stops (pty-job.mjs).
  // On Linux outer-session leads the session, and inner-session in the sandbox
  // the command's (outer-session.c, inner-session.c). fds 3 and 4 are the
  // sockets to inner-session.
  const outStdio = (v) => (v === 'inherit' ? v : outPtys[v].slave)
  const stdio = pty ? ptyStdio(Boolean(process.stderr.isTTY), pty.slave) : [plan.stdin, outStdio(plan.stdout), outStdio(plan.stderr)]
  const spawnOptions = { cwd: workdir, env: childEnv, detached: true }
  let child
  if (LINUX) child = spawn(HELPERS.outerSession, [String(process.pid), pty ? 'pty' : 'nopty', ...bwrap.argv], { ...spawnOptions, stdio: [...stdio, 'pipe', 'pipe', 'pipe'] })
  else if (pty) child = spawn(PTY_SESSION, ['/bin/bash', '-c', wrapped], { ...spawnOptions, stdio: [...stdio, 'pipe', 'pipe'] })
  else child = spawn('/bin/bash', ['-c', wrapped], { ...spawnOptions, stdio: [...stdio, 'pipe'] })
  childPid = child.pid
  if (LINUX && child.pid !== undefined) {
    childExit = new Promise((resolve) => child.on('exit', resolve))
    sendSignal = signalSender(child.stdio[3], { log })
    child.stdio[ARGS_FD].on('error', (e) => log('bwrap options:', e.message))
    child.stdio[ARGS_FD].end(nulEnded(bwrap.options))
    sendCommand(child.stdio[3], { writable: bwrap.writable, argv: innerArgv })
    // In pty mode PtyJob reads it.
    if (!pty) child.stdio[3].resume()
    serveSigning(child.stdio[4], signPayload, { maxBytes: SIGN_MAX_BYTES, log })
  }
  if (!LINUX && child.pid !== undefined && child.stdio[3]) reaper = new Reaper(child.stdio[3], { log })
  let events
  if (pty && child.pid !== undefined) {
    // SIGTSTP from outside sets the terminal back before the launcher stops
    // (job.stopFromOutside). To stop, the launcher sends SIGTSTP again
    // without the listener, so that the default action stops it (the outer
    // shell shows a usual stop, not one by SIGSTOP), and the kernel ignores it
    // in an orphaned process group, where nothing would continue it.
    const onTstp = () => job.stopFromOutside()
    const stopBy = (target) => {
      process.off('SIGTSTP', onTstp)
      try {
        process.kill(target, 'SIGTSTP')
      } catch {
      } finally {
        process.on('SIGTSTP', onTstp)
      }
    }
    job = new PtyJob({
      relay,
      isForeground: () => isForeground(process.pid),
      kill: (pid, sig) => {
        try {
          process.kill(pid, sig)
        } catch {}
      },
      ...(LINUX ? { send: sendLinux } : {}),
      // On the command's stop, the launcher's own process group, as vim
      // stops itself. From outside, the launcher only, as the signal did.
      stopSelf: ({ group }) => stopBy(group ? 0 : process.pid),
      onConfirm: (result) => reportConfirm(result, 'stop'),
      // On Linux inner-session always tells that the command was continued.
      ...(LINUX ? {} : { isStopped: processStopped }),
      log,
    })
    events = job.attach(child, child.stdio[LINUX ? 3 : 4])
    process.on('SIGCONT', () => job.continued())
    process.on('SIGTSTP', onTstp)
  }
  if (pty) {
    fs.closeSync(pty.slave)
    pty.slave = undefined
    // What the launcher writes on stderr from now on, if stderr is the
    // terminal too, may hold names from the sandbox (the warnings of
    // extraWrite): the queries in it are counted for the check at the end.
    if (relay.lateReplies && sameTerminal(0, 2)) {
      countStderr(relay)
      stderrCounted = true
    }
    relay.start()
    // In the background (stopped and put there while starting), wait for fg.
    job?.reconcile()
  }
  for (const o of outPtys) {
    fs.closeSync(o.slave)
    o.slave = undefined
    o.relay.start()
  }
  // Keys on the terminal signal the launcher only: in pty mode they go to
  // the pty, and otherwise the command is in another session. Pass the
  // signal to the command's group. SIGCONT: a group stopped (Ctrl-Z) holds
  // the signal until it continues.
  // SIGHUP may mean that the terminal is gone: check it.
  for (const sig of SIGNALS) {
    process.on(sig, () => {
      if (sig === 'SIGHUP') {
        if (!passHup(hangup)) {
          log('hangup: got SIGHUP; not passed to the command (the terminal was found gone)')
          return
        }
        log('hangup: got SIGHUP')
      }
      // In pty mode childPid is pty-session, which must not get them: it
      // would end, and the command with it (reap).
      if (job) job.signal(sig)
      else {
        killGroup(sig)
        killGroup('SIGCONT')
      }
      if (sig === 'SIGHUP') hangup?.check({ retry: true, hup: true, why: WHY_SIGHUP })
    })
  }
  // After the handlers above: a signal that came since the spawn reaches them.
  hold.release()
  hold = undefined
  // Without pty mode, a command that writes nothing tells nothing when the
  // launcher gets no SIGHUP (a disowned job): check stdout and stderr every
  // few seconds. Not stdin alone: sbx cmd > log 2>&1 &! keeps running after
  // the tab is closed, as outside the sandbox.
  if (hangup && pollsTerminal({ ptyMode, nohup: NOHUP, stdoutTTY: process.stdout.isTTY, stderrTTY: process.stderr.isTTY })) {
    const outputTerminalFds = Object.fromEntries(Object.entries(terminalFds).filter(([fd]) => fd !== '0'))
    hangup.poll(POLL_TERMINAL_MS, () => checkTerminal(outputTerminalFds))
    log(`hangup: checking the terminal every ${POLL_TERMINAL_MS / 1000}s`)
  }
  if (!ptyMode) {
    // Ctrl-Z stops the command and the launcher, as when they shared the
    // process group. The command's group is orphaned (its parent, the
    // launcher, is in another session), and SIGTSTP does not stop it:
    // SIGSTOP does. The command cannot set the terminal back then: the
    // launcher turns on what it left off on the output ptys before it stops,
    // and off again on fg (suspend-modes.mjs).
    suspend = new SuspendControl({
      modes: new SuspendModes({ outPtys, log }),
      hasOutput: () => outPtys.length > 0,
      ended: () => commandEnded,
      foreground: () => isForegroundAsync(process.pid),
      stopGroup: () => killGroup('SIGSTOP'),
      stopSelf: () => process.kill(process.pid, 'SIGSTOP'),
      log,
    })
    process.on('SIGTSTP', () => suspend.onStop())
    process.on('SIGCONT', () => {
      killGroup('SIGCONT')
      // The size may have changed while stopped or in the background, when
      // the launcher gets no SIGWINCH (and node keeps the old size).
      for (const o of outPtys) {
        const size = readSize(o.fd)
        if (size) o.relay.resize(size)
      }
      suspend.onContinue()
    })
  }
  let startError
  exitCode = await new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 1) : 1)))
    child.on('error', (e) => {
      startError = e
      resolve(1)
    })
  })
  exitConsole()
  hangup?.stop()
  if (job) {
    // The last events (the pid of a command that ended at once, for one).
    await Promise.race([events, new Promise((resolve) => setTimeout(resolve, 1000))])
    job.end()
    if (!job.started) {
      const msg = `cannot start the ${LINUX ? 'command' : 'pty session helper'}${startError ? `: ${startError.message}` : ''}`
      exitMessage(`sandbox: ${msg}`, 'error:', msg)
      exitCode = 1
      startError = undefined
    }
  }
  if (startError) exitMessage(`sandbox: ${startError.message}`, 'error:', startError.message)
  commandEnded = true
  // The output held for Ctrl-Z is written, before the end of the relays.
  await suspend?.finish()
  // End the processes left in the group (pty mode) and in the sandbox.
  await reap()
  if (pty && child.pid !== undefined) {
    // Show the output written before the command ended.
    await relay.waitEnd(1000)
  }
  if (outPtys.length > 0) {
    // Show the output written before the command ended. Processes left
    // holding an output pty keep it open: stop waiting after a second. They
    // cannot write it once it is closed below.
    const until = Date.now() + 1000
    await Promise.all(outPtys.map((o) => o.relay.waitEnd(Math.max(0, until - Date.now()))))
  }
} catch (e) {
  exitConsole()
  if (e instanceof StartInterrupted) {
    interruptedBy = e.signal
    exitCode = 128 + (os.constants.signals[e.signal] ?? 1)
    log('interrupted:', e.message)
  } else exitMessage(`sandbox: ${e.message}`, 'error:', e.stack ?? e.message)
} finally {
  // ---------- 8. exit ----------
  exitConsole()
  hangup?.stop()
  // After a failure in the try: the command may still run.
  await reap()
  // The relay closes the master; the slave is left only on a failure before
  // the command started.
  if (relay) await relay.close().catch(() => {})
  if (pty?.slave !== undefined) {
    try {
      fs.closeSync(pty.slave)
    } catch {}
  }
  for (const o of outPtys) {
    // The relay sets back the states of the terminal the command may have
    // left changed (see TermFilter.restore): after the command's output, and
    // before the warnings below.
    const closed = o.relay ? await o.relay.close().catch(() => undefined) : undefined
    const removed = o.filter?.stats()
    if (removed?.count > 0) log(`output pty of fd ${o.fd}: removed or replaced ${removed.count} control sequences or bytes; the first: ${removed.samples.join(' | ')}`)
    if (closed?.restored.length > 0) {
      const result = closed.skipped ? 'not set back (the background with tostop)' : closed.error ? `setting them back failed: ${closed.error.message}` : 'set them back'
      log(`output pty of fd ${o.fd}: the command may have left ${closed.restored.join(', ')} changed;`, result)
    }
    if (o.slave !== undefined) {
      try {
        fs.closeSync(o.slave)
      } catch {}
    }
  }
  // After the relays: the output of the command first, and the terminal back.
  if (reapWarning) exitMessage(reapWarning, 'reaper:', reapWarning)
  signServer?.close()
  if (!LINUX) rmrf(signSock)
  rmrf(stateFiles.zdot)
  try {
    checkExtraWrite({ atExit: true })
  } catch (e) {
    // A directory under extraWrite was replaced while the launcher was
    // reading it: it is left alone, and the next start checks it again.
    if (e instanceof ReplacedError) {
      exitMessage(`sandbox: warning: extraWrite: ${e.message}`, 'extraWrite:', e.message)
    }
  }
  // Stop the proxy: leftover sandbox processes lose the network (and the
  // credentials it adds).
  await SandboxManager.reset().catch(() => {})
  if (srtTmp) rmrf(srtTmp)
  log('exit', exitCode)
}
// Before the terminal goes back to the outer shell: drop the terminal's
// answers to what the sandbox and the launcher wrote (late-reply.mjs). Last,
// after everything the launcher writes to the terminal.
if (relay) {
  if (!hangup?.detected) {
    // stderr is another stream: what is written to it reaches the terminal
    // before the query. Only then: a stderr that is a stuck pipe would never
    // call back.
    // Not in the background: the check is skipped there, and a write could
    // stop the launcher (tostop).
    if (stderrCounted && isForeground(process.pid)) await new Promise((resolve) => process.stderr.write('', () => resolve()))
    reportConfirm(await relay.confirm(), 'exit')
  }
  relay.stopInput('exit')
}
// In the background (bg, or kill %1 while stopped), the runtime would reset
// the terminal when it exits: after setRawMode it stops by SIGTTOU (a job
// left "Stopped (tty output)"), and it writes the mode of the start back
// over the outer shell's. It skips descriptors that are closed.
if (pty && !isForeground(process.pid)) {
  for (const fd of [0, 1, 2]) {
    try {
      fs.closeSync(fd)
    } catch {}
  }
}
// Held over the cleanup above (a failure or an interrupted start): a signal
// there would leave srt's files (its CA's key) in TMPDIR.
hold?.release()
if (interruptedBy) exitBySignal(interruptedBy)
process.exit(exitCode)

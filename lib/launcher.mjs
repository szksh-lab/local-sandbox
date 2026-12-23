// launcher: runs outside the sandbox. It starts the srt sandbox and its proxy,
// adds the GitHub tokens and the configured API headers to requests in the proxy,
// and signs commits for the sandbox. Secrets never enter the sandbox.
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SandboxManager } from '@anthropic-ai/sandbox-runtime'
import { expandHome as expandHomeOf, extraWriteRules, injectTarget, loadConfig, scanExtraWrite, writableRoots } from './config.mjs'
import { CommandValue, filteredPath, headerLines, linkChainError, resolveCommand, runCommand } from './values.mjs'
import { receivePackRefusal } from './receive-pack.mjs'
import { replaceWith } from './replace.mjs'
import { appendProfileRules, oauthCallbackRules, ownTty, ttyRules } from './profile.mjs'
import { claudeArgs, envOf, sandboxSettings, systemPrompt } from './claude-args.mjs'

const HOME = os.homedir()
const SRC_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const STATE = path.join(HOME, '.local/state/local-sandbox')
const SHARE = path.join(HOME, '.local/share/local-sandbox')
const LOG_DIR = path.join(STATE, 'log')
// Work dir of replaceWith: not writable from the sandbox, same volume as SHARE.
const STATE_TMP = path.join(STATE, 'tmp')
const CLAUDE_DIR = path.join(SHARE, 'claude')
const SBX_TMP = path.join(SHARE, 'tmp')
const CACHE = path.join(SHARE, 'cache')
// The sandbox's own clones, hubs and worktrees. Git outside never runs there.
const SBX_REPOS = path.join(SHARE, 'repos/github.com')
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

fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 })
fs.mkdirSync(STATE_TMP, { recursive: true, mode: 0o700 })
const logStream = fs.createWriteStream(path.join(LOG_DIR, 'launcher.log'), { flags: 'a', mode: 0o600 })
// Never log tokens, header values, or the output of value commands.
function log(...args) {
  logStream.write(`${new Date().toISOString()} [${process.pid}] ${args.join(' ')}\n`)
}

function fatal(msg) {
  process.stderr.write(`sandbox: ${msg}\n`)
  log('fatal:', msg)
  process.exit(1)
}

function expandHome(p) {
  return expandHomeOf(p, HOME)
}

// Quote one word for a POSIX shell.
function shq(s) {
  return `'${String(s).replaceAll("'", "'\\''")}'`
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, ...opts },
      (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr, err })
      },
    )
    if (opts.input !== undefined) {
      child.stdin.end(opts.input)
    } else {
      child.stdin?.end()
    }
  })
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
const config = (() => {
  try {
    const { config, userPath } = loadConfig({ srcDir: SRC_DIR, home: HOME, env: process.env })
    log('config', userPath)
    return config
  } catch (e) {
    fatal(e.message)
  }
})()
// The outside repositories (outerRepos): the only places the launcher runs
// git on, and where memory is copied from.
const OUTER_REPOS = (config.outerRepos ?? []).map((r) => path.resolve(expandHome(r)))
const workdir = process.env.SBX_WORKDIR
if (!workdir || !path.isAbsolute(workdir)) fatal('SBX_WORKDIR is not set; run sclaude or sbx')

// The places the sandbox can write: commands run outside never come from there.
const ROOTS = writableRoots(config, HOME)
// Commands that print values (tokens, headers, CA certificates) run in the
// approved copy (with its aqua.yaml, if aqua is used), with a PATH without
// directories the sandbox can write.
const commandContext = { pathEnv: process.env.PATH, roots: ROOTS, home: HOME, cwd: SRC_DIR, env: process.env }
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
      const err = linkChainError(p, ROOTS)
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

// ---------- 4. Claude Code config dir ----------

// Make every directory from `root` down to `dir` a real directory (not a
// symlink). The sandbox can write under SHARE, so it may have planted links.
function ensureRealDir(root, dir) {
  const rel = path.relative(root, dir)
  let cur = root
  for (const part of ['', ...rel.split(path.sep).filter(Boolean)]) {
    cur = part ? path.join(cur, part) : cur
    let st
    try {
      st = fs.lstatSync(cur)
    } catch {
      fs.mkdirSync(cur, { mode: 0o700 })
      continue
    }
    if (!st.isDirectory() || st.isSymbolicLink()) {
      log('replacing a non-directory at', cur)
      fs.rmSync(cur, { recursive: true, force: true })
      fs.mkdirSync(cur, { mode: 0o700 })
    }
  }
}


function writeFileAtomic(dest, content, mode = 0o600) {
  replaceWith(dest, (tmp) => fs.writeFileSync(tmp, content, { mode, flag: 'wx' }), STATE_TMP)
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true })
}

function withLock(fn) {
  const lock = path.join(STATE, 'claude-dir.lock')
  const deadline = Date.now() + 30_000
  for (;;) {
    try {
      fs.mkdirSync(lock)
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (Date.now() > deadline) fatal(`cannot take the lock ${lock}; remove it if no launcher is running`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
  }
  try {
    return fn()
  } finally {
    fs.rmdirSync(lock)
  }
}

// The directory Claude Code names a project's memory after: the path with
// every character but [A-Za-z0-9] replaced by "-".
function slugOf(p) {
  return p.replace(/[^A-Za-z0-9]/g, '-')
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

function isUnder(p, root) {
  return p.startsWith(root + path.sep)
}

// Where to copy the outside memory from, in order of preference: the first
// source with a memory is copied to each of its targets (as slugs).
async function projectMemorySources(dir) {
  if (isUnder(dir, SBX_REPOS)) {
    // Started with -C. Git never runs here: decide by the path that start.sh
    // resolved, as <owner>/<repo> or <owner>/<repo>+worktrees/<worktree>.
    const parts = path.relative(SBX_REPOS, dir).split(path.sep)
    if (parts.length < 2) return []
    const [owner, name] = parts
    const m = /^(.+)\+worktrees$/.exec(name)
    if (m && parts.length < 3) return []
    const repo = m ? m[1] : name
    const sources = OUTER_REPOS.flatMap((root) => [path.join(root, owner, `${repo}+worktrees`, '.bare'), path.join(root, owner, repo)])
    // Claude Code keys the memory by the main worktree, which git alone can
    // tell: the hub, or a plain clone that wt made the worktree from.
    const targets = m
      ? [path.join(SBX_REPOS, owner, name, '.bare'), path.join(SBX_REPOS, owner, repo)]
      : [path.join(SBX_REPOS, owner, repo)]
    return sources.map((source) => ({ source, targets }))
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
    const r = await run(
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

// MCP server definitions may carry credentials (static headers, tokens in
// env). Drop them: the sandbox can read its .claude.json.
const SECRET_ENV_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|API_?KEY|PRIVATE/i
function sanitizeMcpServers(servers) {
  if (!servers || typeof servers !== 'object') return {}
  const out = {}
  for (const [name, def] of Object.entries(servers)) {
    if (!def || typeof def !== 'object') continue
    const d = { ...def }
    for (const k of ['headers', 'headersHelper']) {
      if (k in d) {
        log('mcp server', name, ': dropped', k)
        delete d[k]
      }
    }
    if (d.env && typeof d.env === 'object') {
      const env = {}
      for (const [k, v] of Object.entries(d.env)) {
        if (SECRET_ENV_NAME.test(k)) log('mcp server', name, ': dropped env', k)
        else env[k] = v
      }
      d.env = env
    }
    out[name] = d
  }
  return out
}

function copyRegularFiles(src, dest) {
  ensureRealDir(path.dirname(dest), dest)
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name)
    const d = path.join(dest, ent.name)
    // EXCL: never write through an entry planted at the destination.
    if (ent.isFile()) fs.copyFileSync(s, d, fs.constants.COPYFILE_EXCL)
    else if (ent.isDirectory()) copyRegularFiles(s, d)
    // symlinks and others are not copied
  }
}

// The extraWrite places: remove symlinks (the sandbox could point them
// anywhere) and stop on names srt would read as wider rules.
function checkExtraWrite({ atExit = false } = {}) {
  const problems = scanExtraWrite(config, HOME, (msg) => {
    process.stderr.write(`sandbox: warning: ${msg}\n`)
    log('extraWrite:', msg)
  })
  if (problems.length === 0) return
  const msg = `extraWrite: remove or rename these outside the sandbox:\n  ${problems.join('\n  ')}`
  if (atExit) {
    process.stderr.write(`sandbox: warning: ${msg}\n`)
    log('extraWrite:', msg)
  } else fatal(msg)
}

async function prepareClaudeDir() {
  const memorySources = await projectMemorySources(workdir)
  withLock(() => {
    // SHARE itself is not writable from the sandbox; what is under it is.
    fs.mkdirSync(SHARE, { recursive: true, mode: 0o700 })
    for (const d of [CLAUDE_DIR, SBX_TMP, CACHE, SBX_REPOS]) ensureRealDir(SHARE, d)
    // Read-only views of the user's Claude Code settings.
    for (const item of config.claudeReadable) {
      const target = path.join(HOME, '.claude', item)
      const dest = path.join(CLAUDE_DIR, item)
      ensureRealDir(CLAUDE_DIR, path.dirname(dest))
      if (!fs.existsSync(target)) {
        rmrf(dest)
        continue
      }
      replaceWith(dest, (tmp) => fs.symlinkSync(target, tmp), STATE_TMP)
    }
    // settings.json: a copy without the deny rules meant for outside (they
    // keep the outside Claude Code out of the directories the sandbox writes).
    writeFileAtomic(path.join(CLAUDE_DIR, 'settings.json'), JSON.stringify(settings, null, 2))
    // .claude.json: only the chosen keys of ~/.claude.json. From the
    // sandbox's previous copy, keep only the trust the sandbox accepted
    // (it affects only the Claude Code in the sandbox), so the dialog shows
    // once per project (never under SBX_REPOS with trustSandboxRepos).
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
    const out = {}
    for (const k of config.claudeJsonKeys) if (k in src) out[k] = src[k]
    if (out.mcpServers) out.mcpServers = sanitizeMcpServers(out.mcpServers)
    out.projects = {}
    for (const projects of [src.projects, prev.projects]) {
      if (!projects || typeof projects !== 'object') continue
      for (const [p, v] of Object.entries(projects)) {
        if (v?.hasTrustDialogAccepted === true) out.projects[p] = { hasTrustDialogAccepted: true }
      }
    }
    // trustSandboxRepos: trust the sandbox's repos, so that the --add-dir of
    // sclaude does not ask at every start. It changes nothing at the boundary
    // (their hooks, MCP servers and skills run in the sandbox), but Claude
    // Code passes the trust down: every repository cloned there opens without
    // the trust dialog (see README).
    // Kept from the previous copy when it was true: drop it when it is not.
    if (config.trustSandboxRepos === true) out.projects[SBX_REPOS] = { hasTrustDialogAccepted: true }
    else delete out.projects[SBX_REPOS]
    writeFileAtomic(path.join(CLAUDE_DIR, '.claude.json'), JSON.stringify(out, null, 2))
    // Session records stay; only the memory is replaced by the outside copy.
    ensureRealDir(CLAUDE_DIR, path.join(CLAUDE_DIR, 'projects'))
    for (const { source, targets } of memorySources) {
      const mem = path.join(HOME, '.claude/projects', slugOf(source), 'memory')
      if (!fs.existsSync(mem)) continue
      for (const target of targets) {
        const projDir = path.join(CLAUDE_DIR, 'projects', slugOf(target))
        ensureRealDir(CLAUDE_DIR, projDir)
        replaceWith(path.join(projDir, 'memory'), (tmp) => copyRegularFiles(mem, tmp), STATE_TMP)
      }
      log('copied memory from', mem)
      break
    }
    // aqua's "policy allow" records: the sandbox has its own AQUA_ROOT_DIR, so
    // copy the outside records, or aqua refuses the local registries of the
    // global config. The policy files themselves are not writable from the
    // sandbox.
    const hostPolicies = path.join(HOST_AQUA_ROOT, 'policies')
    if (USE_AQUA && fs.existsSync(hostPolicies)) {
      ensureRealDir(SHARE, path.join(CACHE, 'aqua'))
      replaceWith(path.join(CACHE, 'aqua/policies'), (tmp) => copyRegularFiles(hostPolicies, tmp), STATE_TMP)
    }
    checkExtraWrite()
  })
}

// Files the launcher writes that the sandbox must not change.
function prepareStateFiles(sandboxPath, sandboxEnv) {
  const zdot = path.join(STATE, 'zdotdir')
  const gh = path.join(STATE, 'gh')
  fs.mkdirSync(zdot, { recursive: true, mode: 0o700 })
  fs.mkdirSync(gh, { recursive: true, mode: 0o700 })
  const exports = Object.entries({ ...sandboxEnv, PATH: sandboxPath })
    .map(([k, v]) => `export ${k}=${shq(v)}`)
    .join('\n')
  const rc = `# written by local-sandbox; not ~/.zshrc\n${exports}\n`
  writeFileAtomic(path.join(zdot, '.zshenv'), rc, 0o644)
  writeFileAtomic(path.join(zdot, '.zshrc'), rc, 0o644)
  if (!fs.existsSync(path.join(gh, 'config.yml'))) writeFileAtomic(path.join(gh, 'config.yml'), '', 0o644)
  if (!fs.existsSync(path.join(STATE, 'npmrc'))) writeFileAtomic(path.join(STATE, 'npmrc'), '', 0o644)
  // The guide to the sandbox's repos for Claude Code (--append-system-prompt-file).
  const systemPromptFile = path.join(STATE, 'system-prompt.md')
  writeFileAtomic(systemPromptFile, `${systemPrompt(SBX_REPOS, config.claudeSystemPrompt)}\n`, 0o644)
  return { zdot, gh, npmrc: path.join(STATE, 'npmrc'), systemPromptFile }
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

async function filterRequest(request, info) {
  const url = new URL(request.url)
  const host = url.hostname.toLowerCase()
  const method = request.method.toUpperCase()
  const rawPath = rawPathOf(request, info)
  let decision
  if (info?.unshownBody && (await info.unshownBody())) {
    decision = deny(`a body on ${method} is not allowed`)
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

const signingKey = await (async () => {
  const r = await run('/usr/bin/git', ['config', '--global', 'user.signingkey'], { cwd: STATE })
  return r.code === 0 ? r.stdout.toString().trim() : ''
})()
const gpgProgram = await (async () => {
  const r = await run('/usr/bin/git', ['config', '--global', 'gpg.program'], { cwd: STATE })
  const p = r.code === 0 ? r.stdout.toString().trim() : ''
  return p || 'gpg'
})()
const signSock = path.join(STATE, `sign-${process.pid}.sock`)

function startSignServer() {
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
      const head = payload.subarray(0, 80).toString('latin1')
      if (!/^(tree|object) ([0-9a-f]{40}|[0-9a-f]{64})\n/.test(head)) {
        log('sign: refused a payload that is not a commit or tag')
        return reply({ code: 1, stderr: Buffer.from('local-sandbox: only commits and tags are signed\n').toString('base64') })
      }
      if (!signingKey) {
        return reply({ code: 1, stderr: Buffer.from('local-sandbox: user.signingkey is not set outside the sandbox\n').toString('base64') })
      }
      // Found and checked on every request, as the commands that print values:
      // gpg never comes from a place the sandbox can write.
      let gpg
      try {
        gpg = resolveCommand(gpgProgram, commandContext)
      } catch (e) {
        log('sign: gpg:', e.message)
        return reply({ code: 1, stderr: Buffer.from(`local-sandbox: gpg: ${e.message}\n`).toString('base64') })
      }
      const r = await run(gpg, ['--status-fd=2', '-bsau', signingKey], {
        cwd: STATE,
        input: payload,
        env: { ...process.env, PATH: filteredPath(process.env.PATH, ROOTS) },
      })
      log('sign: gpg exited', r.code)
      reply({ code: r.code, stdout: r.stdout.toString('base64'), stderr: r.stderr.toString('base64') })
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

const sbxAquaRoot = path.join(CACHE, 'aqua')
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
        AQUA_ROOT_DIR: sbxAquaRoot,
        // aqua would stat the ghtkn config, which the sandbox cannot read.
        AQUA_GHTKN_ENABLED: 'false',
      }
    : {}),
  GH_NO_UPDATE_NOTIFIER: '1',
  ANTHROPIC_CUSTOM_HEADERS: '',
  SBX_SIGN_SOCK: signSock,
  SBX_ORGS_RESOLVED: orgs.join(','),
  SBX_DEFAULT_ORG: defaultOrg ?? '',
  LOCAL_SANDBOX: '1',
  SBX_REPOS,
  // inject's placeholders (not secrets: Claude Code refuses to start without
  // a credential). The proxy replaces them with the real values.
  ...Object.assign({}, ...injects.map((e) => e.placeholderEnv)),
  // The one port the profile lets Claude Code listen on (MCP OAuth redirect).
  ...(mode === 'claude' && config.mcpOAuthCallbackPort ? { MCP_OAUTH_CALLBACK_PORT: String(config.mcpOAuthCallbackPort) } : {}),
}
const hostPath = (process.env.PATH ?? '').split(':').filter((d) => d && d !== path.join(HOME, '.local/bin'))
const sandboxPath = [path.join(SRC_DIR, 'lib'), ...(USE_AQUA ? [path.join(sbxAquaRoot, 'bin')] : []), path.join(CACHE, 'go/bin'), ...hostPath].join(':')

await prepareClaudeDir()
const stateFiles = prepareStateFiles(sandboxPath, sandboxEnv)
const signServer = await startSignServer()

const extraWrite = extraWriteRules(config, HOME)

// Interactive use (Claude Code's TUI) needs ioctl on the terminal; see tty.mjs.
const tty = ownTty()

const sandboxConfig = {
  allowPty: tty !== undefined,
  network: {
    allowedDomains: [...new Set([...config.allowedDomains, ...injects.map((e) => e.host)])],
    deniedDomains: [],
    filterRequest,
    refuseOpaqueTunnels: true,
    tlsTerminate: { extraCaCertPaths: process.env.NODE_EXTRA_CA_CERTS ? [process.env.NODE_EXTRA_CA_CERTS] : [] },
    allowUnixSockets: [signSock],
  },
  filesystem: {
    denyRead: config.denyRead.map(expandHome),
    allowRead: config.claudeReadable.map((i) => path.join(HOME, '.claude', i)),
    allowWrite: [
      ...extraWrite.allow,
      `${CLAUDE_DIR}/**/*`,
      `${SBX_TMP}/**/*`,
      `${CACHE}/**/*`,
      `${path.dirname(SBX_REPOS)}/**/*`,
    ],
    // No dotfiles (.git, .claude, .envrc...) in the extraWrite places.
    denyWrite: extraWrite.deny,
  },
}

let exitCode = 1
try {
  await SandboxManager.initialize(sandboxConfig)
  // srt sets TMPDIR of the wrapped command from this.
  process.env.CLAUDE_CODE_TMPDIR = SBX_TMP

  const inner = mode === 'claude' ? [claudeBin, ...claudeArgs(command, SBX_REPOS, stateFiles.systemPromptFile)] : command
  const cmdline = ['/bin/bash', path.join(SRC_DIR, 'lib/inner.sh'), ...inner].map(shq).join(' ')
  const wrapped = appendProfileRules(
    await SandboxManager.wrapWithSandbox(cmdline, 'bash'),
    [
      ...(tty ? ttyRules(tty) : []),
      ...(mode === 'claude' && config.mcpOAuthCallbackPort ? oauthCallbackRules(config.mcpOAuthCallbackPort) : []),
    ],
    { pty: tty !== undefined },
  )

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
    SHELL: '/bin/zsh',
    ZDOTDIR: stateFiles.zdot,
    GH_CONFIG_DIR: stateFiles.gh,
    NPM_CONFIG_USERCONFIG: stateFiles.npmrc,
    SBX_SRC_DIR: SRC_DIR,
  })

  log('start', mode, 'orgs', orgs.join(','), 'cwd', workdir)
  const child = spawn('/bin/bash', ['-c', wrapped], { cwd: workdir, env: childEnv, stdio: 'inherit' })
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) {
    process.on(sig, () => {
      if (sig !== 'SIGINT') child.kill(sig)
    })
  }
  exitCode = await new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 1) : 1)))
    child.on('error', (e) => {
      process.stderr.write(`sandbox: ${e.message}\n`)
      resolve(1)
    })
  })
} catch (e) {
  process.stderr.write(`sandbox: ${e.message}\n`)
  log('error:', e.stack ?? e.message)
} finally {
  // ---------- 8. exit ----------
  signServer.close()
  rmrf(signSock)
  try {
    checkExtraWrite({ atExit: true })
  } catch {}
  // Stop the proxy: leftover sandbox processes lose the network (and the
  // credentials it adds).
  await SandboxManager.reset().catch(() => {})
  log('exit', exitCode)
  logStream.end()
}
process.exit(exitCode)

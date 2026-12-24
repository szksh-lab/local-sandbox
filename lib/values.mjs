// Values that commands run outside the sandbox print: GitHub tokens, API
// headers, CA certificates. Also the signing server's reply to gpg-sign.
// No dependencies.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { rootCertificates } from 'node:tls'
import { expandHome, hasHistory, historyDirError, withHistory, writablePlace, writablePlaceError } from './config.mjs'

export const COMMAND_TIMEOUT_MS = 30_000
const REFRESH_MARGIN_MS = 10 * 60 * 1000
const RETRY_MS = 30 * 1000
const DEFAULT_CACHE_SECONDS = 300

// Why a PATH directory must not be given to commands run outside, or
// undefined: the way to it goes through a place the sandbox can change
// (writablePlace), it cannot be read, or a symlink in it does. Commands run
// outside look names up in PATH, and the checks of resolveCommand do not
// cover what they start: a symlink to a place the sandbox can write would run
// what the sandbox put there. A symlink counts whatever it points to (a file,
// a directory, nothing): the sandbox can put a file there later. Each entry is
// joined as it is, so ".." in dir is taken as the OS takes it. A directory
// in which an entry of the extraWrite history let the sandbox create files
// (historyDirError) counts as well, whatever is in it now: the sandbox, or a
// process left from that start, can put a command there later. The history
// lets the sandbox write only what matches its patterns, so writablePlace
// does not find the directory itself. `quiet`: a missing directory, too
// common in PATH to log, or one the sandbox can write. A way through the data
// volume is logged, missing or not: the user wrote that name.
function pathDirReason(dir, roots) {
  if (!dir || !path.isAbsolute(dir)) return { quiet: true }
  const w = writablePlace(dir, roots)
  if (w?.dataVolume) return { reason: writablePlaceError(dir, roots) }
  if (w) return { quiet: true }
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOENT') return { quiet: true }
    return { reason: `cannot read it (${e.code ?? e.message})` }
  }
  if (hasHistory(roots)) {
    // native: ".." after a symlink is taken as the OS takes it, as readdir did.
    let realDir
    try {
      realDir = fs.realpathSync.native(dir)
    } catch (e) {
      return { reason: `cannot resolve it (${e.code ?? e.message})` }
    }
    const err = historyDirError(realDir, dir, roots)
    if (err) return { reason: err }
  }
  for (const e of entries) {
    if (!e.isSymbolicLink()) continue
    const err = writablePlaceError(joinRaw(dir, e.name), roots)
    if (err) return { reason: err }
  }
  return undefined
}

// PATH for commands run outside, with the directories skipped and why
// (pathDirReason; not the ones the sandbox writes, relative or missing ones,
// which are skipped silently). Each directory is checked once per call; the
// result is not kept between calls. log gets one line per skipped directory
// with a reason.
export function filteredPathInfo(pathEnv, roots, log = () => {}) {
  const seen = new Map()
  const kept = []
  const skipped = []
  for (const d of (pathEnv ?? '').split(':')) {
    if (!seen.has(d)) {
      const r = pathDirReason(d, roots)
      seen.set(d, r)
      if (r?.reason) {
        skipped.push({ dir: d, reason: r.reason })
        log(`PATH: skipped ${d}: ${r.reason}`)
      }
    }
    if (!seen.get(d)) kept.push(d)
  }
  return { path: kept.join(':'), skipped }
}

export function filteredPath(pathEnv, roots, log) {
  return filteredPathInfo(pathEnv, roots, log).path
}

// log passing each line only once: the same directory is skipped on every
// command and signing.
export function onceLog(log) {
  const done = new Set()
  return (msg) => {
    if (done.has(msg)) return
    done.add(msg)
    log(msg)
  }
}

// Why the file at p must not be used outside the sandbox, or undefined. The
// way to p (each step, and the steps of every symlink's target, with ".." as
// the OS takes it) must not go through a place the sandbox can write, and p
// must be a file. With missingOk, a missing file is fine (the way to it is
// still checked: the sandbox must not be able to create it).
export function linkChainError(p, roots, { missingOk = false } = {}) {
  const err = writablePlaceError(p, roots)
  if (err) return err
  let st
  try {
    st = fs.statSync(p)
  } catch {
    return missingOk ? undefined : `${p} does not exist`
  }
  if (!st.isFile()) return `${p} is not a file`
  return undefined
}

// The path to run for a command name or path, checked. Throws on errors.
// The found path is returned as it is (not its real path): aqua's proxy
// decides the tool by the name it is called with.
// filtered: the result of filteredPathInfo, to look the name up in the same
// PATH as the one given to the command.
export function resolveCommand(name, { pathEnv, roots, home, log, filtered }) {
  if (typeof name !== 'string' || name === '') throw new Error('the command is empty')
  let found
  if (name.startsWith('~/') || path.isAbsolute(name)) {
    found = expandHome(name, home)
  } else if (name.includes('/')) {
    throw new Error(`${name}: a relative path with "/" is not allowed; use a name or an absolute path`)
  } else {
    const f = filtered ?? filteredPathInfo(pathEnv, roots, log)
    for (const dir of f.path.split(':')) {
      if (!dir) continue
      const p = path.join(dir, name)
      try {
        fs.accessSync(p, fs.constants.X_OK)
        if (fs.statSync(p).isFile()) {
          found = p
          break
        }
      } catch {}
    }
    if (!found) {
      const why = f.skipped.map((x) => `; skipped ${x.dir}: ${x.reason}`).join('')
      throw new Error(`${name} is not found in PATH (directories the sandbox can write, or with a symlink through such a place, are skipped)${why}`)
    }
  }
  const err = linkChainError(found, roots)
  if (err) throw new Error(err)
  return found
}

// The keys git reads the OpenPGP signing program from. They are synonyms and
// the last one read wins (gpg-interface.c). git config --get-regexp matches
// the key with the section and the name lowercased and the subsection as it
// is, as git compares it.
export const GPG_PROGRAM_REGEXP = '^gpg\\.(openpgp\\.)?program$'

// The gpg program from the output of
// `git config -z --get-regexp GPG_PROGRAM_REGEXP`, as git decides it:
// 'gpg' if neither key is set, '' if git would fail to sign (a key without a
// value anywhere, or an empty last value), or else the last value.
export function gpgProgramFrom(stdout) {
  const records = stdout.split('\0')
  // The output ends with \0 (or is empty).
  records.pop()
  if (records.length === 0) return 'gpg'
  let value
  for (const r of records) {
    const i = r.indexOf('\n')
    // "[gpg] program" without "=": git stops with "missing value".
    if (i === -1) return ''
    value = r.slice(i + 1)
  }
  return value.trim()
}

// The keys the signing server reads from the git config outside, and the
// keys that make git read other files.
export const SIGNING_CONFIG_REGEXP = '^(user\\.signingkey|gpg\\.(openpgp\\.)?program|include\\.path|includeif\\..*\\.path)$'

// Why the signing server must not use a git config file at p, or undefined.
// The way to a file git reads must not go through a place the sandbox can
// write (linkChainError, which takes ".." as the OS does, as git opens the
// path). A missing file is fine when the way to it is (git skips it).
// /dev/null is allowed (GIT_CONFIG_SYSTEM=/dev/null).
export function configFileError(p, roots) {
  if (p === '/dev/null') return undefined
  return linkChainError(p, roots, { missingOk: true })
}

// Join as git does: no normalising, so ".." stays after a symlink.
function joinRaw(dir, p) {
  return p.startsWith('/') ? p : `${dir.endsWith('/') ? dir.slice(0, -1) : dir}/${p}`
}

function dirRaw(p) {
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

// The files git config reads first, before includes, as git decides them from
// the environment: GIT_CONFIG_GLOBAL replaces the XDG file and ~/.gitconfig
// (empty: none), GIT_CONFIG_SYSTEM (empty: none) is listed whatever
// GIT_CONFIG_NOSYSTEM is. git expands no "~" in them; relative paths are
// relative to cwd. The default system file is git's own and is not listed.
export function startConfigFiles({ env, home, cwd }) {
  const files = []
  if (env.GIT_CONFIG_GLOBAL !== undefined) {
    if (env.GIT_CONFIG_GLOBAL !== '') files.push(joinRaw(cwd, env.GIT_CONFIG_GLOBAL))
  } else {
    const xdg = env.XDG_CONFIG_HOME ? joinRaw(cwd, env.XDG_CONFIG_HOME) : `${home}/.config`
    files.push(`${xdg}/git/config`, `${home}/.gitconfig`)
  }
  if (env.GIT_CONFIG_SYSTEM) files.push(joinRaw(cwd, env.GIT_CONFIG_SYSTEM))
  return files
}

// The signing key and gpg program from the result of
// `git config -z --show-origin --show-scope --get-regexp SIGNING_CONFIG_REGEXP`
// ({ code: 0 or 1, stdout }), or why the signing server must refuse:
// { signingKey, gpgProgram, error }. check(path) returns why a file git reads
// must not be used (configFileError in the launcher). Reasons are taken in
// order: the start files, then each record as git printed it (the file it is
// in, then for an include the file it reads), then the key, then gpg.
export function signingConfigFrom({ code, stdout }, { env, home, cwd, check }) {
  for (const f of startConfigFiles({ env, home, cwd })) {
    const err = check(f)
    if (err) return { error: `your git config reads ${f}: ${err}` }
  }
  const fields = code === 0 ? stdout.split('\0') : ['']
  // The output ends with \0 (or is empty).
  fields.pop()
  const keys = []
  const programs = []
  for (let i = 0; i + 2 < fields.length; i += 3) {
    // scope is not used: macOS git reads its own file with scope "unknown".
    const origin = fields[i + 1]
    const rec = fields[i + 2]
    const nl = rec.indexOf('\n')
    const key = nl === -1 ? rec : rec.slice(0, nl)
    const value = nl === -1 ? undefined : rec.slice(nl + 1)
    let file
    if (origin.startsWith('file:')) {
      file = joinRaw(cwd, origin.slice('file:'.length))
      const err = check(file)
      if (err) return { error: `your git config reads ${file}: ${err}` }
    } else if (origin !== 'command line:') {
      return { error: `${key} comes from ${origin}, which local-sandbox does not check` }
    }
    if (key === 'include.path' || (key.startsWith('includeif.') && key.endsWith('.path'))) {
      // git stops on an include without a value, so this is not reached.
      if (value === undefined) return { error: `${key} has no value` }
      let target
      if (value.startsWith('~/')) target = home + value.slice(1)
      else if (value.startsWith('~') || value.startsWith('%(')) {
        return { error: `your git config includes ${value}, which local-sandbox does not resolve` }
      } else if (value.startsWith('/')) target = value
      // git refuses a relative include from the command line.
      else if (file === undefined) return { error: `your git config includes ${value} from the command line` }
      else target = joinRaw(dirRaw(file), value)
      const err = check(target)
      if (err) return { error: `your git config reads ${target}: ${err}` }
    } else if (key === 'user.signingkey') {
      keys.push(value)
    } else {
      programs.push(nl === -1 ? `${key}\0` : `${rec}\0`)
    }
  }
  // git fails on a key without a value, wherever it is.
  const signingKey = keys.includes(undefined) ? '' : (keys.at(-1) ?? '').trim()
  if (!signingKey) return { error: 'user.signingkey is not set outside the sandbox' }
  const gpgProgram = gpgProgramFrom(programs.join(''))
  if (gpgProgram === '') return { error: 'gpg: gpg.program or gpg.openpgp.program in your git config is empty or has no value' }
  return { signingKey, gpgProgram }
}

function fieldOf(obj, dotted) {
  let cur = obj
  for (const k of dotted.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[k]
  }
  return cur
}

// Parse a command's stdout by the spec. Returns { value, expiresAt } or
// throws (the message never has the output).
export function parseValue(stdout, spec) {
  if ((spec.format ?? 'text') === 'text') {
    const value = stdout.trim()
    if (value === '') throw new Error('the output is empty')
    return { value, expiresAt: undefined }
  }
  let obj
  try {
    obj = JSON.parse(stdout)
  } catch {
    throw new Error('the output is not JSON')
  }
  const value = fieldOf(obj, spec.tokenField)
  if (typeof value !== 'string' || value === '') throw new Error(`${spec.tokenField} is not a non-empty string`)
  let expiresAt
  if (spec.expiresField) {
    const e = fieldOf(obj, spec.expiresField)
    expiresAt = typeof e === 'number' ? e : typeof e === 'string' ? Date.parse(e) : NaN
    if (Number.isNaN(expiresAt)) throw new Error(`${spec.expiresField} is not a date or epoch milliseconds`)
  }
  return { value, expiresAt }
}

// Errors of a value spec (config validation), as strings.
export function valueSpecErrors(spec, where) {
  const errors = []
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return [`${where} must be an object`]
  const known = new Set(['command', 'format', 'tokenField', 'expiresField', 'cacheSeconds', 'hint'])
  for (const k of Object.keys(spec)) if (!known.has(k)) errors.push(`${where}: unknown key ${k}`)
  if (!Array.isArray(spec.command) || spec.command.length === 0 || !spec.command.every((a) => typeof a === 'string')) {
    errors.push(`${where}.command must be a non-empty array of strings`)
  } else {
    const c = spec.command[0]
    if (c === '' || (c.includes('/') && !c.startsWith('/') && !c.startsWith('~/'))) {
      errors.push(`${where}.command: ${c} must be a name or an absolute path`)
    }
  }
  const format = spec.format ?? 'text'
  if (format !== 'text' && format !== 'json') errors.push(`${where}.format must be text or json`)
  if (format === 'json' && typeof spec.tokenField !== 'string') errors.push(`${where}.tokenField is required for json`)
  if (format === 'text' && (spec.tokenField || spec.expiresField)) errors.push(`${where}: tokenField and expiresField need format json`)
  if (spec.cacheSeconds !== undefined && !(Number.isInteger(spec.cacheSeconds) && spec.cacheSeconds >= 0)) {
    errors.push(`${where}.cacheSeconds must be a non-negative integer`)
  }
  if (spec.hint !== undefined && typeof spec.hint !== 'string') errors.push(`${where}.hint must be a string`)
  return errors
}

// Why a command run with execFile did not end with an exit code, as a
// sentence about file, or undefined when it did (err is undefined or has a
// numeric code). err.message is not used: it has the arguments.
export function execFailure(err, file) {
  if (!err || typeof err.code === 'number') return undefined
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return `${file} was stopped because its output was too large`
  if (typeof err.code === 'string') return `cannot run ${file}: ${err.code}`
  if (err.signal) return `${file} was killed by ${err.signal}`
  return `${file} failed`
}

// The signing server's reply to gpg-sign, from gpg's result ({ code, stdout,
// stderr } with Buffers) and execFailure's reason, if any. The reason follows
// what gpg printed, on a line of its own.
export function signReply(r, failure) {
  let stderr = r.stderr
  if (failure) {
    const sep = stderr.length > 0 && stderr[stderr.length - 1] !== 0x0a ? '\n' : ''
    stderr = Buffer.concat([stderr, Buffer.from(`${sep}local-sandbox: gpg: ${failure}\n`)])
  }
  return { code: r.code, stdout: r.stdout.toString('base64'), stderr: stderr.toString('base64') }
}

// Run a file, writing opts.input to its stdin, and resolve with its exit code
// (1 when it has none), stdout, stderr, and the error of execFile. Never
// rejects. A write to stdin fails (EPIPE) when the command ends without
// reading all of the input; that error is in stdinError instead of being
// thrown, and the result is the command's as usual.
export function runFile(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let stdinError
    const child = execFile(
      cmd,
      args,
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, ...opts },
      (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr, err, stdinError })
      },
    )
    child.stdin?.on('error', (e) => {
      stdinError = e
    })
    if (opts.input !== undefined) {
      child.stdin.end(opts.input)
    } else {
      child.stdin?.end()
    }
  })
}

// Run a command and return its stdout, or throw. Resolved and checked again
// on every run: what the path leads to may have changed since the start.
// roots: an array of the places the sandbox can write, or writablePlaces.
// readHistory, if given, reads the extraWrite history again for this run, as
// a launcher started since may have added entries before starting its
// sandbox; all the checks of the run use what it read.
export function runCommand(argv, { pathEnv, roots, readHistory, home, cwd, env, log, timeout = COMMAND_TIMEOUT_MS }) {
  const places = readHistory ? withHistory(roots, readHistory()) : roots
  const filtered = filteredPathInfo(pathEnv, places, log)
  const file = resolveCommand(argv[0], { pathEnv, roots: places, home, filtered })
  const childPath = filtered.path
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      argv.slice(1),
      { cwd, env: { ...env, PATH: childPath }, timeout, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) reject(new Error(`${argv[0]} failed (${err.killed ? 'timed out' : `exit ${err.code}`})`))
        else resolve(stdout)
      },
    )
    child.stdin?.end()
  })
}

// One value a spec yields, cached and refreshed by the rules of the spec.
//   - with an expiry: refreshed 10 minutes before it; the old value is used
//     until it expires; refreshes are tried once per 30 seconds
//   - without: refreshed after cacheSeconds (0: never), once per 30 seconds
export class CommandValue {
  constructor(spec, { argv, run, log = () => {}, label }) {
    this.spec = spec
    this.argv = argv ?? spec.command
    this.run = run
    this.log = log
    this.label = label
    this.current = undefined // { value, expiresAt, fetchedAt }
    this.lastTry = 0
    this.inflight = undefined
  }

  needsRefresh(now) {
    const c = this.current
    if (!c) return true
    if (c.expiresAt !== undefined) return c.expiresAt - now <= REFRESH_MARGIN_MS
    const s = this.spec.cacheSeconds ?? DEFAULT_CACHE_SECONDS
    return s !== 0 && now - c.fetchedAt >= s * 1000
  }

  async fetch() {
    this.lastTry = Date.now()
    try {
      const got = parseValue(await this.run(this.argv), this.spec)
      const c = this.current
      if (c && got.expiresAt !== undefined && got.expiresAt === c.expiresAt) return
      this.current = { ...got, fetchedAt: Date.now() }
    } catch (e) {
      this.log(`cannot get ${this.label}: ${e.message}`)
    }
  }

  async get() {
    const now = Date.now()
    if (this.needsRefresh(now) && (!this.current || now - this.lastTry >= RETRY_MS)) {
      this.inflight ??= this.fetch().finally(() => (this.inflight = undefined))
      await this.inflight
    }
    const c = this.current
    if (!c) return undefined
    if (c.expiresAt !== undefined && c.expiresAt <= Date.now()) return undefined
    return c.value
  }
}

// Parse "Name: value" lines (the form of ANTHROPIC_CUSTOM_HEADERS).
export function headerLines(text) {
  const headers = []
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i <= 0) continue
    headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()])
  }
  return headers
}

// The PEM CERTIFICATE blocks in text.
export function certificateBlocks(text) {
  return text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []
}

// The DER of a PEM block, to compare certificates regardless of line breaks.
function certificateKey(block) {
  return Buffer.from(block.replace(/-----[^-]+-----/g, ''), 'base64').toString('base64')
}

// Collect the caCerts PEMs. Elements that fail are skipped (with a log).
// Certificates among the standard roots or already collected are left out: srt
// puts the result after the standard roots in the sandbox's trust bundle, and
// the curl of macOS (LibreSSL) fails every request if one is there twice.
export async function collectCaCerts(config, ctx) {
  const blocks = []
  const seen = new Set(rootCertificates.map(certificateKey))
  for (const [i, e] of (config.caCerts ?? []).entries()) {
    try {
      let text
      if (e.path !== undefined) {
        const p = expandHome(e.path, ctx.home)
        const err = writablePlaceError(p, ctx.roots)
        if (err) throw new Error(err)
        text = fs.readFileSync(p, 'utf8')
      } else {
        text = await runCommand(e.command, ctx)
      }
      for (const block of certificateBlocks(text)) {
        const key = certificateKey(block)
        if (seen.has(key)) continue
        seen.add(key)
        blocks.push(block)
      }
    } catch (err) {
      ctx.log(`caCerts[${i}]: ${err.message}`)
    }
  }
  return blocks
}

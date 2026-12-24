// Values that commands run outside the sandbox print: GitHub tokens, API
// headers, CA certificates. Also the signing server's reply to gpg-sign.
// No dependencies (start.sh runs collect-ca.mjs
// before node_modules is checked).
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { expandHome, realpathLoose, underWritable } from './config.mjs'

export const COMMAND_TIMEOUT_MS = 30_000
const REFRESH_MARGIN_MS = 10 * 60 * 1000
const RETRY_MS = 30 * 1000
const DEFAULT_CACHE_SECONDS = 300
const MAX_LINKS = 40

// PATH without relative entries and directories the sandbox can write.
export function filteredPath(pathEnv, roots) {
  return (pathEnv ?? '')
    .split(':')
    .filter((d) => d && path.isAbsolute(d) && !underWritable(d, roots))
    .join(':')
}

// Follow p link by link. Every directory a link sits in, and the final file,
// must be outside the places the sandbox can write. Returns the error or
// undefined.
export function linkChainError(p, roots) {
  let cur = p
  for (let i = 0; i < MAX_LINKS; i++) {
    const dir = path.dirname(cur)
    const w = underWritable(dir, roots)
    if (w) return `${cur} is in ${w}, which the sandbox can write`
    let st
    try {
      st = fs.lstatSync(cur)
    } catch {
      return `${cur} does not exist`
    }
    if (!st.isSymbolicLink()) {
      if (!st.isFile()) return `${cur} is not a file`
      const w2 = underWritable(cur, roots)
      if (w2) return `${cur} is in ${w2}, which the sandbox can write`
      return undefined
    }
    cur = path.resolve(dir, fs.readlinkSync(cur))
  }
  return `${p} has too many symlinks`
}

// The path to run for a command name or path, checked. Throws on errors.
// The found path is returned as it is (not its real path): aqua's proxy
// decides the tool by the name it is called with.
export function resolveCommand(name, { pathEnv, roots, home }) {
  if (typeof name !== 'string' || name === '') throw new Error('the command is empty')
  let found
  if (name.startsWith('~/') || path.isAbsolute(name)) {
    found = expandHome(name, home)
  } else if (name.includes('/')) {
    throw new Error(`${name}: a relative path with "/" is not allowed; use a name or an absolute path`)
  } else {
    for (const dir of filteredPath(pathEnv, roots).split(':')) {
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
    if (!found) throw new Error(`${name} is not found in PATH (directories the sandbox can write are skipped)`)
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
export function runCommand(argv, { pathEnv, roots, home, cwd, env, timeout = COMMAND_TIMEOUT_MS }) {
  const file = resolveCommand(argv[0], { pathEnv, roots, home })
  const childPath = filteredPath(pathEnv, roots)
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

// Collect the caCerts PEMs. Elements that fail are skipped (with a log).
export async function collectCaCerts(config, ctx) {
  const blocks = []
  for (const [i, e] of (config.caCerts ?? []).entries()) {
    try {
      let text
      if (e.path !== undefined) {
        const p = expandHome(e.path, ctx.home)
        const w = underWritable(realpathLoose(p), ctx.roots)
        if (w) throw new Error(`${p} is in ${w}, which the sandbox can write`)
        text = fs.readFileSync(p, 'utf8')
      } else {
        text = await runCommand(e.command, ctx)
      }
      blocks.push(...certificateBlocks(text))
    } catch (err) {
      ctx.log(`caCerts[${i}]: ${err.message}`)
    }
  }
  return blocks
}

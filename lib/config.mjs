// The configuration: the defaults (config.json in the installed copy) and the
// user's config (${XDG_CONFIG_HOME:-~/.config}/local-sandbox/config.json),
// merged and checked. No dependencies: sbx-approve and start.sh may run it
// before node_modules exists.
import fs from 'node:fs'
import path from 'node:path'
import { forbiddenEnvNames } from './env-check.mjs'

// Arrays the user's config appends to (the defaults cannot be removed).
const APPENDED_KEYS = ['allowedDomains', 'denyRead', 'claudeReadable', 'claudeJsonKeys', 'env', 'claudeEnv', 'writeAllow']
// Keys the user's config replaces.
const REPLACED_KEYS = ['orgs', 'mcpOAuthCallbackPort', 'trustSandboxRepos', 'outerRepos', 'extraWrite', 'setEnv', 'claudeSystemPrompt']
export const KNOWN_KEYS = new Set([...APPENDED_KEYS, ...REPLACED_KEYS])

const WILDCARD = /[*?[\]]/

export function expandHome(p, home) {
  return p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p
}

export function userConfigPath(env, home) {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, '.config')
  return path.join(base, 'local-sandbox', 'config.json')
}

export function mergeConfig(defaults, user) {
  const out = structuredClone(defaults)
  for (const [k, v] of Object.entries(user)) {
    if (APPENDED_KEYS.includes(k)) out[k] = [...(out[k] ?? []), ...(Array.isArray(v) ? v : [v])]
    else out[k] = v
  }
  return out
}

function isUnderOrSame(p, root) {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

// The real path of p, or of its deepest existing ancestor joined with the rest.
export function realpathLoose(p) {
  let cur = p
  const rest = []
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest)
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return p
      rest.unshift(path.basename(cur))
      cur = parent
    }
  }
}

// The places the sandbox can write, as real paths. Every check of "is this a
// place the sandbox can write" uses this list.
export function writableRoots(config, home) {
  const roots = [
    path.join(home, '.local/share/local-sandbox'),
    '/tmp/claude',
    '/private/tmp/claude',
    ...(config.extraWrite ?? []).map((e) => expandHome(e.dir, home)),
  ]
  return [...new Set(roots.map(realpathLoose))]
}

export function underWritable(p, roots) {
  const real = realpathLoose(p)
  return roots.find((r) => isUnderOrSame(real, r))
}

// Static checks of one file's keys.
function unknownKeys(obj) {
  return Object.keys(obj).filter((k) => !KNOWN_KEYS.has(k))
}

function checkFilesPattern(pattern) {
  if (typeof pattern !== 'string' || pattern === '') return 'must be a non-empty string'
  if (pattern.startsWith('/')) return 'must be relative'
  for (const seg of pattern.split('/')) {
    if (seg === '') return 'has an empty segment'
    if (seg === '..' || seg.startsWith('.')) return 'has a segment starting with "."'
    if (seg.includes('**')) return 'cannot have **'
    if (/[?[\]]/.test(seg)) return 'cannot have ?, [ or ]'
  }
  return undefined
}

// Errors of the merged config that need no file system.
export function staticErrors(config) {
  const errors = []
  for (const key of ['env', 'claudeEnv']) {
    const bad = forbiddenEnvNames(config[key] ?? [])
    if (bad.length > 0) errors.push(`${key} cannot have ${bad.join(', ')}: they change how bash runs outside the sandbox`)
  }
  for (const item of config.claudeReadable ?? []) {
    if (typeof item !== 'string' || item === '' || item.startsWith('/') || item.split('/').some((s) => s === '' || s === '..')) {
      errors.push(`claudeReadable: ${JSON.stringify(item)} must be a relative path under ~/.claude without ".." or empty segments`)
    }
  }
  if (config.orgs !== undefined && !(Array.isArray(config.orgs) && config.orgs.every((o) => typeof o === 'string' && o !== ''))) {
    errors.push('orgs must be an array of names')
  }
  for (const r of config.outerRepos ?? []) {
    if (typeof r !== 'string' || !(r.startsWith('/') || r.startsWith('~/'))) errors.push(`outerRepos: ${JSON.stringify(r)} must be an absolute path`)
  }
  if (config.setEnv !== undefined) {
    if (!config.setEnv || typeof config.setEnv !== 'object' || Array.isArray(config.setEnv)) errors.push('setEnv must be an object')
    else {
      const bad = forbiddenEnvNames(Object.keys(config.setEnv))
      if (bad.length > 0) errors.push(`setEnv cannot have ${bad.join(', ')}: they change how bash runs outside the sandbox`)
      for (const [k, v] of Object.entries(config.setEnv)) {
        if (typeof v !== 'string') errors.push(`setEnv.${k} must be a string`)
        if (k.startsWith('SBX_')) errors.push(`setEnv cannot have ${k}: names starting with SBX_ are the launcher's`)
      }
    }
  }
  if (config.claudeSystemPrompt !== undefined && typeof config.claudeSystemPrompt !== 'string') {
    errors.push('claudeSystemPrompt must be a string')
  }
  for (const e of config.extraWrite ?? []) {
    if (!e || typeof e.dir !== 'string' || !Array.isArray(e.files) || e.files.length === 0) {
      errors.push(`extraWrite: ${JSON.stringify(e)} needs dir (a string) and files (a non-empty array)`)
      continue
    }
    if (!(e.dir.startsWith('/') || e.dir.startsWith('~/'))) errors.push(`extraWrite: dir ${e.dir} must be an absolute path`)
    if (e.dir.split('/').some((s) => WILDCARD.test(s))) errors.push(`extraWrite: dir ${e.dir} cannot have *, ?, [ or ]`)
    for (const f of e.files) {
      const why = checkFilesPattern(f)
      if (why) errors.push(`extraWrite: files ${JSON.stringify(f)} ${why}`)
    }
    for (const k of Object.keys(e)) if (k !== 'dir' && k !== 'files') errors.push(`extraWrite: unknown key ${k}`)
  }
  return errors
}

// Whether a directory is inside a git dir: an ancestor (or itself) holds HEAD
// and objects.
function inGitDir(dir) {
  let cur = dir
  for (;;) {
    if (fs.existsSync(path.join(cur, 'HEAD')) && fs.existsSync(path.join(cur, 'objects'))) return true
    const parent = path.dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
}

// Errors that need the file system.
export function placeErrors(config, home, userPath) {
  const errors = []
  const roots = writableRoots(config, home)
  const fixedRoots = writableRoots({}, home)
  if (userPath && fs.existsSync(userPath) && underWritable(userPath, roots)) {
    errors.push(`${userPath} is in a place the sandbox can write`)
  }
  const state = realpathLoose(path.join(home, '.local/state/local-sandbox'))
  for (const e of config.extraWrite ?? []) {
    const real = realpathLoose(expandHome(e.dir, home))
    if (real.split(path.sep).some((s) => s.startsWith('.'))) errors.push(`extraWrite: dir ${e.dir} (${real}) has a segment starting with "."`)
    if (real.split(path.sep).some((s) => WILDCARD.test(s))) errors.push(`extraWrite: dir ${e.dir} (${real}) cannot have *, ?, [ or ]`)
    if (fixedRoots.some((r) => isUnderOrSame(real, r)) || isUnderOrSame(real, state)) {
      errors.push(`extraWrite: dir ${e.dir} (${real}) is in the sandbox's or the launcher's directories`)
    }
    if (inGitDir(real)) errors.push(`extraWrite: dir ${e.dir} (${real}) is in a git dir`)
  }
  for (const r of config.outerRepos ?? []) {
    const real = realpathLoose(expandHome(r, home))
    if (fixedRoots.some((w) => isUnderOrSame(real, w) || isUnderOrSame(w, real))) {
      errors.push(`outerRepos: ${r} (${real}) is in or contains a place the sandbox can write`)
    }
  }
  return errors
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return undefined
    throw new Error(`cannot read ${file}: ${e.message}`)
  }
}

// The merged and checked config. Throws an Error with all the problems.
export function loadConfig({ srcDir, home, env }) {
  const defaultsPath = path.join(srcDir, 'config.json')
  const defaults = readJson(defaultsPath)
  if (!defaults) throw new Error(`${defaultsPath} is missing`)
  const userPath = userConfigPath(env, home)
  const user = readJson(userPath) ?? {}
  if (!user || typeof user !== 'object' || Array.isArray(user)) throw new Error(`${userPath} is not a JSON object`)
  const errors = []
  for (const [file, obj] of [[defaultsPath, defaults], [userPath, user]]) {
    const bad = unknownKeys(obj)
    if (bad.length > 0) errors.push(`${file}: unknown keys ${bad.join(', ')}`)
  }
  const config = mergeConfig(defaults, user)
  errors.push(...staticErrors(config))
  if (errors.length === 0) errors.push(...placeErrors(config, home, userPath))
  if (errors.length > 0) throw new Error(`invalid config:\n  ${errors.join('\n  ')}`)
  return { config, userPath }
}

// ---------- extraWrite ----------

function segmentRegExp(seg) {
  return new RegExp(`^${seg.split('*').map((s) => s.replace(/[.+^${}()|\\]/g, '\\$&')).join('[^/]*')}$`)
}

// srt rules for extraWrite: allow the patterns under the real dir, deny every
// dotfile below it.
export function extraWriteRules(config, home) {
  const allow = []
  const deny = []
  for (const e of config.extraWrite ?? []) {
    const dir = realpathLoose(expandHome(e.dir, home))
    for (const f of e.files) allow.push(`${dir}/${f}`)
    deny.push(`${dir}/**/.*`)
  }
  return { allow, deny }
}

// Walk each extraWrite pattern from its dir. Symlinks on the way are removed
// (with a warning). Entries whose names have wildcard characters (srt also
// reads such a pattern as the literal path, allowing everything below it) and
// directories matching the last segment are reported, not removed.
export function scanExtraWrite(config, home, warn) {
  const problems = []
  for (const e of config.extraWrite ?? []) {
    const dir = realpathLoose(expandHome(e.dir, home))
    for (const f of e.files) {
      const segs = f.split('/')
      const walk = (cur, i) => {
        let entries
        try {
          entries = fs.readdirSync(cur, { withFileTypes: true })
        } catch {
          return
        }
        const re = segmentRegExp(segs[i])
        const last = i === segs.length - 1
        for (const ent of entries) {
          if (!re.test(ent.name)) continue
          const p = path.join(cur, ent.name)
          if (ent.isSymbolicLink()) {
            warn(`removing a symlink in ${e.dir}: ${p}`)
            try {
              fs.unlinkSync(p)
            } catch {}
            continue
          }
          if (WILDCARD.test(ent.name)) {
            problems.push(`${p} has *, ?, [ or ] in its name`)
            continue
          }
          if (last) {
            if (ent.isDirectory()) problems.push(`${p} is a directory matching ${f}`)
          } else if (ent.isDirectory()) {
            walk(p, i + 1)
          }
        }
      }
      walk(dir, 0)
    }
  }
  return [...new Set(problems)]
}

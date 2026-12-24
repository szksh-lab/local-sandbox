// The configuration: the defaults (config.json in the install directory) and the
// user's config (${XDG_CONFIG_HOME:-~/.config}/local-sandbox/config.json),
// merged and checked. No dependencies.
import fs from 'node:fs'
import path from 'node:path'
import { forbiddenEnvNames } from './env-check.mjs'
import { inExistingDir } from './replace.mjs'
import { escapeNewlines } from './term-filter.mjs'
import { valueSpecErrors } from './values.mjs'

// Arrays the user's config appends to (the defaults cannot be removed).
const APPENDED_KEYS = ['allowedDomains', 'denyRead', 'claudeReadable', 'claudeJsonKeys', 'env', 'claudeEnv', 'writeAllow', 'inject', 'caCerts', 'mcpOAuth']
// Keys the user's config replaces.
const REPLACED_KEYS = ['github', 'claudePath', 'mcpOAuthCallbackPort', 'trustSandboxRepos', 'outerRepos', 'extraWrite', 'setEnv', 'claudeSystemPrompt']
export const KNOWN_KEYS = new Set([...APPENDED_KEYS, ...REPLACED_KEYS])
// Appended keys whose elements are strings (claudeReadable has its own check).
const STRING_ARRAY_KEYS = ['allowedDomains', 'denyRead', 'claudeJsonKeys', 'env', 'claudeEnv']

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

// The port for the MCP OAuth redirect of Claude Code in the sandbox, or null.
// Opened only when a writeAllow entry keeps Authorization: elsewhere the proxy
// removes it, so tokens Claude Code got by OAuth in the sandbox are of no use,
// and an open port would only let the sandbox receive authorization codes.
export function oauthCallbackPort(config) {
  if (!config.mcpOAuthCallbackPort) return null
  return (config.writeAllow ?? []).some((w) => w?.keepAuthorization) ? config.mcpOAuthCallbackPort : null
}

function isUnderOrSame(p, root) {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

// The real path of p, or of its deepest existing ancestor joined with the rest.
// The native realpath: fs.realpathSync of Bun folds ".." after a symlink
// before following it, unlike the OS.
export function realpathLoose(p) {
  return resolveLoose(p).real
}

// realpathLoose, and how many segments at the end were not resolved.
function resolveLoose(p) {
  let cur = p
  const rest = []
  for (;;) {
    try {
      return { real: path.join(fs.realpathSync.native(cur), ...rest), unresolved: rest.length }
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return { real: p, unresolved: p.split('/').filter(Boolean).length }
      rest.unshift(path.basename(cur))
      cur = parent
    }
  }
}

// The places the sandbox can write, as real paths. Every check of "is this a
// place the sandbox can write" uses this list. ~/.claude/debug and
// ~/.npm/_logs are writable by srt's default unless denyRead covers them
// (claudeReadable can open ~/.claude/debug again); they are counted always.
export function writableRoots(config, home) {
  const roots = [
    path.join(home, '.local/share/local-sandbox'),
    path.join(home, '.claude/debug'),
    path.join(home, '.npm/_logs'),
    '/tmp/claude',
    '/private/tmp/claude',
  ].map(realpathLoose)
  // extraWrite dirs as resolved at start (resolveExtraWrite), if they were.
  for (const e of config.extraWrite ?? []) roots.push(e.realDir ?? realpathLoose(expandHome(e.dir, home)))
  return [...new Set(roots)]
}

// The places the sandbox can write or could write before, for writablePlace:
// roots (writableRoots) and the extraWrite entries of earlier starts (the
// history, see parseHistory), which processes left from those starts may
// still write. historyFile is named in the messages.
export function writablePlaces(config, home, history) {
  return { roots: writableRoots(config, home), history, historyFile: historyPath(home) }
}

// places as writablePlaces makes them; a plain array is roots alone.
function placesFrom(places) {
  return Array.isArray(places) ? { roots: places, history: EMPTY_HISTORY } : places
}

// places with the history replaced (read again for one run).
export function withHistory(places, history) {
  return { ...placesFrom(places), history }
}

// The entry of history that let the sandbox write the folded place fp, as
// { dir, file }, or undefined.
function historyEntryOf(fp, history) {
  for (const h of history.extraWrite) {
    const file = matchingPattern(fp, h.dir, h.files)
    if (file !== undefined) return { dir: h.dir, file }
  }
  return undefined
}

// The data volume. Through the firmlinks (/usr/share/firmlinks), a path below
// it is another name of /Users, /private and others, which is neither a
// symlink nor told apart by realpath, so the checks by path would not see it.
// Some places in it (/home, the targets of /etc/synthetic.conf) have no other
// name and cannot be used.
const DATA_VOLUME = '/System/Volumes/Data'

// What to tell about a way through DATA_VOLUME.
const DATA_VOLUME_HINT = `${DATA_VOLUME}, the data volume's other name of /Users, /private and others; write the path (and the symlinks on the way) with those names, or do not use a place that has no other name (such as /home)`

// Whether the folded place fp is DATA_VOLUME or below it.
function inDataVolume(fp) {
  return isUnderOrSame(fp, foldPath(DATA_VOLUME))
}

// Whether the sandbox can change what p names: a place on the way to p
// (placesOf: each step, also of every symlink's target) is in one of roots,
// the places the sandbox can write as real paths, or is a place an entry of
// the history let the sandbox write. Judging by p's real path alone would
// miss a symlink in such a place, which the sandbox could point elsewhere
// after the check. A place in DATA_VOLUME counts too (as for extraWrite dirs):
// the comparison by path cannot tell what it is another name of. Letter case
// and Unicode normalization are not told apart. Returns { place, root },
// { place, entry } or { place, dataVolume } for the first such place,
// { tooMany } if the walk followed too many symlinks, or undefined.
export function writablePlace(p, places) {
  const { roots, history } = placesFrom(places)
  const { places: steps, tooMany } = placesOf(p)
  const folded = roots.map(foldPath)
  for (const place of steps) {
    const fp = foldPath(place)
    if (inDataVolume(fp)) return { place, dataVolume: true }
    const i = folded.findIndex((r) => isUnderOrSame(fp, r))
    if (i !== -1) return { place, root: roots[i] }
    const entry = historyEntryOf(fp, history)
    if (entry) return { place, entry }
  }
  return tooMany ? { tooMany: true } : undefined
}

// Whether places has a history (entries of earlier starts).
export function hasHistory(places) {
  return placesFrom(places).history.extraWrite.length > 0
}

// The reason an entry of the history in places let the sandbox create entries
// directly in the real directory realDir (shown as shown), or undefined: a
// pattern has one segment more than the steps from the entry's dir to realDir
// (none when realDir is the dir), and those steps match its first segments,
// so its last segment names entries in realDir. Only text is matched. A place matching a whole pattern
// is not looked at here (writablePlace finds the way to it).
export function historyDirError(realDir, shown, places) {
  const { history, historyFile } = placesFrom(places)
  const fd = foldPath(realDir)
  for (const h of history.extraWrite) {
    const base = foldPath(h.dir)
    if (!isUnderOrSame(fd, base)) continue
    const rel = fd === base ? [] : path.relative(base, fd).split(path.sep)
    const file = h.files.find((f) => {
      const segs = f.normalize('NFC').split('/')
      return segs.length === rel.length + 1 && rel.every((step, i) => segmentRegExp(segs[i], 'i').test(step))
    })
    if (file !== undefined) {
      return `${shown} is ${realDir}, in which the sandbox could create files before (extraWrite dir ${h.dir}, files ${file}); move it out of PATH, or if you have checked what is there, remove ${historyFile} to forget the earlier entries`
    }
  }
  return undefined
}

// What to tell about a place an entry of the history let the sandbox write.
function historyHint(place, entry, historyFile, what) {
  return `${place}, where the sandbox could write before (extraWrite dir ${entry.dir}, files ${entry.file}); ${what}, or if you have checked what is there, remove ${historyFile} to forget the earlier entries`
}

// The reason p must not be used, as writablePlace finds it, or undefined.
export function writablePlaceError(p, places) {
  const w = writablePlace(p, places)
  if (!w) return undefined
  if (w.tooMany) return `${p} has too many symlinks`
  if (w.dataVolume) return `${p} goes through ${DATA_VOLUME_HINT}`
  if (w.entry) return `${p} goes through ${historyHint(w.place, w.entry, placesFrom(places).historyFile, 'move it out of there')}`
  return `${p} goes through ${w.place}, which the sandbox can write`
}

// Static checks of one file's keys.
function unknownKeys(obj) {
  return Object.keys(obj).filter((k) => !KNOWN_KEYS.has(k))
}

export const GITHUB_HOSTS = new Set(['github.com', 'api.github.com', 'uploads.github.com'])

function githubErrors(github) {
  if (github === undefined) return []
  if (!github || typeof github !== 'object' || Array.isArray(github)) return ['github must be an object']
  const errors = []
  for (const k of Object.keys(github)) if (k !== 'orgs' && k !== 'token') errors.push(`github: unknown key ${k}`)
  const orgs = github.orgs ?? []
  if (!(Array.isArray(orgs) && orgs.every((o) => typeof o === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(o)))) {
    errors.push('github.orgs must be an array of organization names')
  }
  if (github.token !== undefined) errors.push(...valueSpecErrors(github.token, 'github.token'))
  else if (orgs.length > 0) errors.push('github.token is required when github.orgs is not empty')
  return errors
}

// The host of an inject URL (lower case, without a trailing dot), or an error.
export function injectTarget(url) {
  let u
  try {
    u = new URL(url)
  } catch {
    return { error: `${url} is not a URL` }
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (GITHUB_HOSTS.has(host)) return { error: `${url}: GitHub hosts cannot be inject targets` }
  if (u.protocol !== 'https:' || (u.port !== '' && u.port !== '443')) return { error: `${url}: only https on port 443 can be an inject target` }
  return { host, basePath: u.pathname.replace(/\/+$/, '') || '/' }
}

// Whether two targets ({ host, basePath }) overlap: the same host, one path
// under the other.
export function targetsOverlap(a, b) {
  if (a.host !== b.host) return false
  const under = (p, pre) => pre === '/' || p === pre || p.startsWith(`${pre}/`)
  return under(a.basePath, b.basePath) || under(b.basePath, a.basePath)
}

function mcpOAuthErrors(list) {
  if (list === undefined) return []
  if (!Array.isArray(list)) return ['mcpOAuth must be an array']
  const errors = []
  const targets = []
  for (const [i, e] of list.entries()) {
    const w = `mcpOAuth[${i}]`
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      errors.push(`${w} must be an object`)
      continue
    }
    for (const k of Object.keys(e)) if (k !== 'url') errors.push(`${w}: unknown key ${k}`)
    if (typeof e.url !== 'string') {
      errors.push(`${w}.url must be a string`)
      continue
    }
    const t = injectTarget(e.url)
    if (t.error) {
      errors.push(`${w}: ${t.error.replace('inject target', 'mcpOAuth target')}`)
      continue
    }
    const j = targets.findIndex((o) => targetsOverlap(o, t))
    if (j !== -1) errors.push(`${w}: ${e.url} overlaps mcpOAuth[${targets[j].index}]`)
    targets.push({ ...t, index: i })
  }
  return errors
}

function envObjectErrors(obj, where) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [`${where} must be an object`]
  const errors = []
  const bad = forbiddenEnvNames(Object.keys(obj))
  if (bad.length > 0) errors.push(`${where} cannot have ${bad.join(', ')}: they change how bash runs outside the sandbox`)
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string') errors.push(`${where}.${k} must be a string`)
    if (k.startsWith('SBX_')) errors.push(`${where} cannot have ${k}: names starting with SBX_ are the launcher's`)
  }
  return errors
}

function injectErrors(inject) {
  const errors = []
  for (const [i, e] of (inject ?? []).entries()) {
    const w = `inject[${i}]`
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      errors.push(`${w} must be an object`)
      continue
    }
    const known = new Set(['url', 'urlEnv', 'modes', 'headerLines', 'headers', 'placeholderEnv'])
    for (const k of Object.keys(e)) if (!known.has(k)) errors.push(`${w}: unknown key ${k}`)
    if ((e.url === undefined) === (e.urlEnv === undefined)) errors.push(`${w} needs either url or urlEnv`)
    if (e.url !== undefined) {
      const t = typeof e.url === 'string' ? injectTarget(e.url) : { error: 'url must be a string' }
      if (t.error) errors.push(`${w}: ${t.error}`)
    }
    if (e.urlEnv !== undefined && !(typeof e.urlEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(e.urlEnv))) {
      errors.push(`${w}.urlEnv must be a variable name`)
    }
    if (e.modes !== undefined && !(Array.isArray(e.modes) && e.modes.every((m) => m === 'claude' || m === 'exec'))) {
      errors.push(`${w}.modes must be a list of claude and exec`)
    }
    if (e.headerLines === undefined && (e.headers ?? []).length === 0) errors.push(`${w} needs headerLines or headers`)
    if (e.headerLines !== undefined) errors.push(...valueSpecErrors(e.headerLines, `${w}.headerLines`))
    if (e.headers !== undefined && !Array.isArray(e.headers)) errors.push(`${w}.headers must be an array`)
    for (const [j, h] of (Array.isArray(e.headers) ? e.headers : []).entries()) {
      const hw = `${w}.headers[${j}]`
      if (!h || typeof h.name !== 'string' || !/^[A-Za-z0-9-]+$/.test(h.name)) {
        errors.push(`${hw}.name must be a header name`)
        continue
      }
      for (const k of Object.keys(h)) if (!['name', 'prefix', 'value', 'fixed'].includes(k)) errors.push(`${hw}: unknown key ${k}`)
      if (h.prefix !== undefined && typeof h.prefix !== 'string') errors.push(`${hw}.prefix must be a string`)
      if ((h.value === undefined) === (h.fixed === undefined)) errors.push(`${hw} needs either value or fixed`)
      if (h.value !== undefined) errors.push(...valueSpecErrors(h.value, `${hw}.value`))
      if (h.fixed !== undefined && typeof h.fixed !== 'string') errors.push(`${hw}.fixed must be a string`)
    }
    if (e.placeholderEnv !== undefined) errors.push(...envObjectErrors(e.placeholderEnv, `${w}.placeholderEnv`))
  }
  return errors
}

function caCertsErrors(caCerts) {
  const errors = []
  for (const [i, e] of (caCerts ?? []).entries()) {
    const w = `caCerts[${i}]`
    if (!e || typeof e !== 'object' || (e.path === undefined) === (e.command === undefined)) {
      errors.push(`${w} needs either path or command`)
      continue
    }
    if (e.path !== undefined && !(typeof e.path === 'string' && (e.path.startsWith('/') || e.path.startsWith('~/')))) {
      errors.push(`${w}.path must be an absolute path`)
    }
    if (e.command !== undefined) errors.push(...valueSpecErrors({ command: e.command }, w))
    for (const k of Object.keys(e)) if (k !== 'path' && k !== 'command') errors.push(`${w}: unknown key ${k}`)
  }
  return errors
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
  for (const key of STRING_ARRAY_KEYS) {
    const v = config[key]
    if (v === undefined) continue
    if (!Array.isArray(v)) {
      errors.push(`${key} must be an array of strings`)
      continue
    }
    for (const item of v) {
      if (typeof item !== 'string') errors.push(`${key}: ${JSON.stringify(item)} must be a string`)
      else if (item === '') errors.push(`${key}: "" must be a non-empty string`)
    }
  }
  for (const key of ['env', 'claudeEnv']) {
    const v = config[key]
    const bad = forbiddenEnvNames((Array.isArray(v) ? v : []).filter((n) => typeof n === 'string' && n !== ''))
    if (bad.length > 0) errors.push(`${key} cannot have ${bad.join(', ')}: they change how bash runs outside the sandbox`)
  }
  for (const item of config.claudeReadable ?? []) {
    // An item of only "." would be ~/.claude itself (splitRel skips ".").
    if (
      typeof item !== 'string' ||
      item === '' ||
      item.startsWith('/') ||
      item.split('/').some((s) => s === '' || s === '..') ||
      item.split('/').every((s) => s === '.')
    ) {
      errors.push(`claudeReadable: ${JSON.stringify(item)} must be a relative path under ~/.claude without ".." or empty segments`)
    }
  }
  errors.push(...githubErrors(config.github), ...injectErrors(config.inject), ...caCertsErrors(config.caCerts), ...mcpOAuthErrors(config.mcpOAuth))
  if (config.claudePath !== undefined && !(typeof config.claudePath === 'string' && (config.claudePath.startsWith('/') || config.claudePath.startsWith('~/')))) {
    errors.push('claudePath must be an absolute path')
  }
  for (const r of config.outerRepos ?? []) {
    if (typeof r !== 'string' || !(r.startsWith('/') || r.startsWith('~/'))) errors.push(`outerRepos: ${JSON.stringify(r)} must be an absolute path`)
  }
  if (config.setEnv !== undefined) errors.push(...envObjectErrors(config.setEnv, 'setEnv'))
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

// How many symlinks placesOf follows for one path before it gives up.
const MAX_SYMLINKS = 40

// Every place the walk from / to p goes through, in order: each step, and the
// steps of every symlink's target (also of dangling and looping ones). A
// symlink the OS cannot resolve is also kept as it is with the rest joined,
// as resolveLoose does. A missing or unreadable step ends the walk with the
// rest joined. tooMany: more than MAX_SYMLINKS symlinks were followed.
export function placesOf(p) {
  const places = []
  const pushRest = (base, rest) => {
    let c = base
    for (const seg of rest) {
      if (seg === '' || seg === '.') continue
      c = seg === '..' ? path.dirname(c) : path.join(c, seg)
      places.push(c)
    }
  }
  const todo = p.split('/')
  let cur = '/'
  let hops = 0
  while (todo.length > 0) {
    const seg = todo.shift()
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      cur = path.dirname(cur)
      continue
    }
    const next = path.join(cur, seg)
    places.push(next)
    let target
    try {
      if (!fs.lstatSync(next).isSymbolicLink()) {
        cur = next
        continue
      }
      target = fs.readlinkSync(next)
    } catch {
      pushRest(next, todo)
      return { places, tooMany: false }
    }
    if (++hops > MAX_SYMLINKS) return { places, tooMany: true }
    try {
      fs.statSync(next)
    } catch {
      pushRest(next, todo)
    }
    if (target.startsWith('/')) cur = '/'
    todo.unshift(...target.split('/'))
  }
  return { places, tooMany: false }
}

// macOS file systems do not tell letter case or Unicode normalization apart.
function foldPath(p) {
  return p.normalize('NFC').toLowerCase()
}

// The places the sandbox itself can write: the fixed roots, and the home
// directories srt makes writable by default unless denyRead covers them
// (claudeReadable can open ~/.claude/debug again).
function sandboxDirs(home) {
  const dirs = [...writableRoots({}, home)]
  for (const rel of ['.local/share/local-sandbox', '.claude/debug', '.npm/_logs']) {
    const p = path.join(home, rel)
    dirs.push(p, realpathLoose(p))
  }
  return [...new Set(dirs.map(foldPath))]
}

// The pattern of files that lets the sandbox write the folded place fp below
// realDir: its segments match the first steps below realDir (what is below a
// match is writable too). realDir itself is not.
function matchingPattern(fp, realDir, files) {
  const base = foldPath(realDir)
  if (fp === base || !isUnderOrSame(fp, base)) return undefined
  const rel = path.relative(base, fp).split(path.sep)
  return files.find((f) => {
    const segs = f.normalize('NFC').split('/')
    return rel.length >= segs.length && segs.every((seg, i) => segmentRegExp(seg, 'i').test(rel[i]))
  })
}

// The install directory (a real path) must not overlap a place an entry of
// the history let the sandbox write: be such a place or below one, contain
// the entry's dir, or contain such a place (the steps from the dir to it match
// the first segments of a pattern). One error per entry.
export function installHistoryErrors(install, history, historyFile) {
  const errors = []
  const fi = foldPath(install)
  for (const h of history.extraWrite) {
    const base = foldPath(h.dir)
    let place
    let file
    if (isUnderOrSame(base, fi)) {
      place = h.dir
      file = h.files[0]
    } else if (isUnderOrSame(fi, base)) {
      const rel = path.relative(base, fi).split(path.sep)
      file = h.files.find((f) => {
        const segs = f.normalize('NFC').split('/')
        const n = Math.min(rel.length, segs.length)
        return segs.slice(0, n).every((seg, i) => segmentRegExp(seg, 'i').test(rel[i]))
      })
      if (file !== undefined) {
        const n = file.split('/').length
        // Below a matching place: that place. Containing one: the dir.
        place = rel.length >= n ? path.join(h.dir, ...install.split(path.sep).slice(-rel.length).slice(0, n)) : h.dir
      }
    }
    if (file === undefined) continue
    errors.push(`local-sandbox is installed in ${install}, which overlaps ${historyHint(place, { dir: h.dir, file }, historyFile, 'install it elsewhere')}`)
  }
  return errors
}

// Who lets the sandbox write place: an extraWrite entry whose pattern matches
// the first steps below its real dir, or the sandbox's own directories.
function writerOf(place, config, dirs) {
  const fp = foldPath(place)
  if (dirs.some((d) => isUnderOrSame(fp, d))) return "the sandbox's directories"
  for (const e of config.extraWrite ?? []) {
    const f = matchingPattern(fp, e.realDir, e.files)
    if (f !== undefined) return `extraWrite dir ${e.dir}, files ${f}`
  }
  return undefined
}

// An extraWrite dir must not go through a place the sandbox can write: the
// sandbox could make it a symlink to anywhere before the next start. Only the
// first such place is reported. Everything before it is out of the sandbox's
// reach, so what the sandbox made cannot hide it.
function overlapError(e, config, home, dirs) {
  const { places, tooMany } = placesOf(expandHome(e.dir, home))
  for (const place of places) {
    if (inDataVolume(foldPath(place))) return `extraWrite: dir ${e.dir} goes through ${DATA_VOLUME_HINT}`
    const who = writerOf(place, config, dirs)
    if (who) return `extraWrite: dir ${e.dir} goes through ${escapeNewlines(place)}, which the sandbox can write (${who})`
  }
  if (tooMany) return `extraWrite: dir ${e.dir} follows too many symlinks`
  return undefined
}

// ---------- extraWrite history ----------

// The extraWrite entries of earlier starts, kept by the launcher in its state
// (the sandbox cannot write it): { version: 1, extraWrite: [{ dir, files }] },
// dir being the real dir resolved at that start. Entries are never removed:
// processes left from those starts may still write with the old profile.
export const EMPTY_HISTORY = Object.freeze({ version: 1, extraWrite: Object.freeze([]) })

export function historyPath(home) {
  return path.join(home, '.local/state/local-sandbox/extra-write-history.json')
}

// The history in the launcher's state, EMPTY_HISTORY if there is none, or an
// Error saying why it cannot be used.
export function readHistory(home) {
  const file = historyPath(home)
  const hint = 'fix or remove it (removing it forgets the extraWrite entries of earlier starts)'
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return EMPTY_HISTORY
    throw new Error(`cannot read ${file}: ${e.message}; ${hint}`)
  }
  try {
    return parseHistory(text)
  } catch (e) {
    throw new Error(`cannot use ${file}: ${e.message}; ${hint}`)
  }
}

// The history read from text, or an Error saying why it cannot be used.
export function parseHistory(text) {
  let h
  try {
    h = JSON.parse(text)
  } catch (e) {
    throw new Error(`not JSON (${e.message})`)
  }
  if (!h || typeof h !== 'object' || Array.isArray(h)) throw new Error('not a JSON object')
  if (h.version !== 1) throw new Error('version is not 1')
  if (!Array.isArray(h.extraWrite)) throw new Error('extraWrite is not an array')
  for (const [i, e] of h.extraWrite.entries()) {
    const w = `extraWrite[${i}]`
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error(`${w} is not an object`)
    if (typeof e.dir !== 'string' || !e.dir.startsWith('/') || e.dir.split('/').slice(1).some((s) => s === '' || s.startsWith('.'))) {
      throw new Error(`${w}.dir is not an absolute path without empty segments or segments starting with "."`)
    }
    if (!Array.isArray(e.files)) throw new Error(`${w}.files is not an array`)
    for (const f of e.files) {
      const bad = checkFilesPattern(f)
      if (bad) throw new Error(`${w}.files: ${JSON.stringify(f)} ${bad}`)
    }
  }
  return h
}

// The history with the entries of config (resolved at start) added. Files of
// the same real dir are merged.
export function mergeHistory(history, config) {
  const out = history.extraWrite.map((e) => ({ dir: e.dir, files: [...e.files] }))
  for (const e of config.extraWrite ?? []) {
    const dir = realDirOf(e)
    let h = out.find((o) => o.dir === dir)
    if (!h) {
      h = { dir, files: [] }
      out.push(h)
    }
    for (const f of e.files) if (!h.files.includes(f)) h.files.push(f)
  }
  return { version: 1, extraWrite: out }
}

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

// An extraWrite dir must not depend on a place an entry of an earlier start
// let the sandbox write: the sandbox (or a process left from that start)
// could have made it a symlink after the last scan. For each dir, among the
// places on the way to it (placesOf) that such an entry covers, it is an
// error if one is a symlink now, or else if the real dir resolved at start is
// not one of them or below it (one was replaced since, or the way goes back
// out of it with ..). One error per dir.
export function historyErrors(config, history, home) {
  const errors = []
  for (const e of config.extraWrite ?? []) {
    const realDir = realDirOf(e)
    const hits = []
    for (const place of placesOf(expandHome(e.dir, home)).places) {
      const fp = foldPath(place)
      for (const h of history.extraWrite) {
        const f = matchingPattern(fp, h.dir, h.files)
        if (f !== undefined) {
          hits.push({ place, who: `extraWrite dir ${h.dir}, files ${f}` })
          break
        }
      }
    }
    const link = hits.find((x) => isSymlink(x.place))
    if (link) {
      errors.push(`extraWrite: dir ${e.dir} goes through ${link.place}, a symlink where the sandbox could write before (${link.who}); remove it if you did not make it, or write the real path it points to as dir if you did`)
      continue
    }
    const away = hits.find((x) => !isUnderOrSame(foldPath(realDir), foldPath(x.place)))
    if (away) {
      errors.push(`extraWrite: dir ${e.dir} was resolved to ${escapeNewlines(realDir)}, not under ${away.place}, where the sandbox could write before (${away.who}); write the real path as dir without "..", or start again if it was being replaced`)
    }
  }
  return errors
}

// Errors that need the file system.
export function placeErrors(config, home, userPath, srcDir, history = EMPTY_HISTORY) {
  const errors = []
  const places = writablePlaces(config, home, history)
  const { roots } = places
  // The launcher runs outside the sandbox: the sandbox must not write any of
  // its files, nor replace a directory above them.
  const install = realpathLoose(srcDir)
  for (const r of roots) {
    if (isUnderOrSame(install, r) || isUnderOrSame(r, install)) {
      errors.push(`local-sandbox is installed in ${install}, which overlaps ${escapeNewlines(r)}, a place the sandbox can write; install it elsewhere or change extraWrite`)
    }
  }
  errors.push(...installHistoryErrors(install, history, places.historyFile))
  const fixedRoots = writableRoots({}, home)
  // Whether or not it exists: it was read before this check, so the sandbox
  // could have removed it since.
  if (userPath) {
    const err = writablePlaceError(userPath, places)
    if (err) errors.push(err)
  }
  const state = realpathLoose(path.join(home, '.local/state/local-sandbox'))
  const dirs = sandboxDirs(home)
  for (const e of config.extraWrite ?? []) {
    const real = e.realDir
    if (real.split(path.sep).some((s) => s.startsWith('.'))) errors.push(`extraWrite: dir ${e.dir} (${escapeNewlines(real)}) has a segment starting with "."`)
    if (real.split(path.sep).some((s) => WILDCARD.test(s))) errors.push(`extraWrite: dir ${e.dir} (${escapeNewlines(real)}) cannot have *, ?, [ or ]`)
    if (fixedRoots.some((r) => isUnderOrSame(real, r)) || isUnderOrSame(real, state)) {
      errors.push(`extraWrite: dir ${e.dir} (${escapeNewlines(real)}) is in the sandbox's or the launcher's directories`)
    } else {
      const overlap = overlapError(e, config, home, dirs)
      if (overlap) errors.push(overlap)
    }
    if (inGitDir(real)) errors.push(`extraWrite: dir ${e.dir} (${escapeNewlines(real)}) is in a git dir`)
  }
  for (const [i, e] of (config.caCerts ?? []).entries()) {
    if (e.path === undefined) continue
    const err = writablePlaceError(expandHome(e.path, home), places)
    if (err) errors.push(`caCerts[${i}]: ${err}`)
  }
  if (config.claudePath !== undefined) {
    const err = writablePlaceError(expandHome(config.claudePath, home), places)
    if (err) errors.push(`claudePath: ${err}`)
  }
  for (const r of config.outerRepos ?? []) {
    const real = realpathLoose(expandHome(r, home))
    if (fixedRoots.some((w) => isUnderOrSame(real, w) || isUnderOrSame(w, real))) {
      errors.push(`outerRepos: ${r} (${escapeNewlines(real)}) is in or contains a place the sandbox can write`)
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
  let history
  if (errors.length === 0) {
    resolveExtraWrite(config, home)
    // Read without the lock: it is replaced with one rename, so this is the
    // old or the new record, never a part of one.
    history = readHistory(home)
    errors.push(...placeErrors(config, home, userPath, srcDir, history))
  }
  if (errors.length > 0) throw new Error(`invalid config:\n  ${errors.join('\n  ')}`)
  for (const key of STRING_ARRAY_KEYS) config[key] ??= []
  return { config, userPath, history }
}

// ---------- extraWrite ----------

function segmentRegExp(seg, flags = '') {
  return new RegExp(`^${seg.split('*').map((s) => s.replace(/[.+^${}()|\\]/g, '\\$&')).join('[^/]*')}$`, flags)
}

// Resolve each extraWrite dir to its real path once (realDir), at start.
// The checks, the srt rules and the scans at start and exit all use it: a
// path resolved again later could follow a symlink the sandbox made.
// realDirUnresolved: how many segments at the end did not exist (or were a
// dangling or looping symlink) then; a symlink there is not a replacement.
export function resolveExtraWrite(config, home) {
  for (const e of config.extraWrite ?? []) {
    const { real, unresolved } = resolveLoose(expandHome(e.dir, home))
    e.realDir = real
    e.realDirUnresolved = unresolved
  }
  return config
}

function realDirOf(e) {
  if (typeof e.realDir !== 'string') throw new Error(`extraWrite: ${e.dir} is not resolved (resolveExtraWrite)`)
  return e.realDir
}

// srt rules for extraWrite: allow the patterns under the real dir, deny every
// dotfile below it.
export function extraWriteRules(config) {
  const allow = []
  const deny = []
  for (const e of config.extraWrite ?? []) {
    const dir = realDirOf(e)
    for (const f of e.files) allow.push(`${dir}/${f}`)
    deny.push(`${dir}/**/.*`)
  }
  return { allow, deny }
}

// Walk each extraWrite pattern from its dir. Symlinks on the way are removed
// (with a warning). Entries whose names have wildcard characters (srt also
// reads such a pattern as the literal path, allowing everything below it) and
// directories matching the last segment are reported, not removed.
// The sandbox can replace some directories on the way (when other rules let
// it write them), so every directory is entered from / one step at a time,
// checking each step is the real directory it saw (lib/replace.mjs), and is
// read and changed only relative to it. Throws ReplacedError when a step was
// replaced; the directory and what is below it are left alone. Directories
// that are missing, are not directories, or cannot be entered or read are
// skipped, and so is a symlink in the part of dir that did not exist at start.
// options.hooks: for tests, afterReaddir(abs) and the hooks of inExistingDir.
export function scanExtraWrite(config, warn, { hooks = {} } = {}) {
  const problems = []
  for (const e of config.extraWrite ?? []) {
    const dir = realDirOf(e)
    const dirSegs = dir.split('/').filter(Boolean)
    // Steps of dir that were not resolved at start: a symlink there was not
    // made by the sandbox replacing a directory, so it is skipped as missing.
    const resolved = dirSegs.length - (e.realDirUnresolved ?? 0)
    const symlinkIsMissing = (step) => step >= resolved && step < dirSegs.length
    for (const f of e.files) {
      const segs = f.split('/')
      // Directories to read: names relative to dir, and the segment index.
      const queue = [{ rel: [], i: 0 }]
      while (queue.length > 0) {
        const { rel, i } = queue.shift()
        const children = inExistingDir('/', [...dirSegs, ...rel], (abs) => {
          let entries
          try {
            entries = fs.readdirSync('.', { withFileTypes: true })
          } catch {
            return []
          }
          hooks.afterReaddir?.(abs)
          const re = segmentRegExp(segs[i])
          const last = i === segs.length - 1
          const next = []
          for (const ent of entries) {
            if (!re.test(ent.name)) continue
            const p = path.join(abs, ent.name)
            if (ent.isSymbolicLink()) {
              warn(`removing a symlink in ${e.dir}: ${escapeNewlines(p)}`)
              try {
                // Relative to the checked directory, and only if it is
                // still a symlink.
                if (fs.lstatSync(ent.name).isSymbolicLink()) fs.unlinkSync(ent.name)
              } catch {}
              continue
            }
            if (WILDCARD.test(ent.name)) {
              problems.push(`${escapeNewlines(p)} has *, ?, [ or ] in its name`)
              continue
            }
            if (last) {
              if (ent.isDirectory()) problems.push(`${escapeNewlines(p)} is a directory matching ${f}`)
            } else if (ent.isDirectory()) {
              next.push({ rel: [...rel, ent.name], i: i + 1 })
            }
          }
          return next
        }, { hooks, symlinkIsMissing })
        if (children) queue.push(...children)
      }
    }
  }
  return [...new Set(problems)]
}

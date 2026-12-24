// Where sclaude copies the outside auto memory from when it is started with -C
// on a directory of the sandbox's repos.
import fs from 'node:fs'
import path from 'node:path'

// The directory Claude Code names a project's memory after: the path with
// every character but [A-Za-z0-9] replaced by "-". Different paths can share
// a slug (My/Org-x and My-Org/x).
export function slugOf(p) {
  return p.replace(/[^A-Za-z0-9]/g, '-')
}

export function isUnder(p, root) {
  return p.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

// The real path of p with the real letter case, or of its deepest existing
// ancestor joined with the rest.
function nativeRealpathLoose(p) {
  let cur = p
  const rest = []
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest)
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return p
      rest.unshift(path.basename(cur))
      cur = parent
    }
  }
}

// Why an existing directory below root is not where real resolves to: a
// symlink below root, or else a name that differs from the real one (letter
// case on a case-insensitive file system). Only for the log.
function mismatchReason(root, source) {
  let cur = root
  for (const part of path.relative(root, source).split(path.sep)) {
    cur = path.join(cur, part)
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return `${cur} is a symlink`
    } catch {
      break
    }
  }
  return 'the name differs from the real one (letter case)'
}

// Check one candidate. Whether it is taken is decided by a single resolution
// of its path, so the sandbox cannot swap it between two checks.
// Returns undefined if it is taken, null if it does not exist outside, or the
// reason it is skipped.
function candidateProblem(root, source, roots) {
  let expected, real
  try {
    expected = path.join(fs.realpathSync.native(root), path.relative(root, source))
    real = fs.realpathSync.native(source)
  } catch {
    return null
  }
  if (real !== expected) return mismatchReason(root, source)
  const w = roots.find((r) => isUnder(expected, r))
  if (w) return `under ${w}, which the sandbox can write`
  // Not below a place the sandbox can write: it cannot change this any more.
  try {
    if (!fs.statSync(real).isDirectory()) return 'not a directory'
  } catch {
    return null
  }
  return undefined
}

// For a directory under sbxRepos (the sandbox's repos), the outside
// candidates in order of preference and the slugs to copy the first memory
// found to. The sandbox names the directories of its repos, so only take a
// candidate that exists outside as itself: a real directory with no symlink
// below the outerRepos entry and the real letter case, not below a place the
// sandbox can write (extraWrite may be inside outerRepos).
// Returns { sources: [{ source, targets }], skipped: [{ source, reason }] }.
// Candidates that do not exist outside are in neither.
export function sandboxMemorySources(dir, { sbxRepos, outerRepos, writableRoots }) {
  const none = { sources: [], skipped: [] }
  // Decide by the path that start.sh resolved, as <owner>/<repo> or
  // <owner>/<repo>+worktrees/<worktree>.
  const parts = path.relative(sbxRepos, dir).split(path.sep)
  if (parts.length < 2) return none
  const [owner, name] = parts
  const m = /^(.+)\+worktrees$/.exec(name)
  if (m && parts.length < 3) return none
  const repo = m ? m[1] : name
  // Claude Code keys the memory by the main worktree, which git alone can
  // tell: the hub, or a plain clone that wt made the worktree from.
  const targets = m
    ? [path.join(sbxRepos, owner, name, '.bare'), path.join(sbxRepos, owner, repo)]
    : [path.join(sbxRepos, owner, repo)]
  const roots = writableRoots.map(nativeRealpathLoose)
  const sources = []
  const skipped = []
  for (const root of outerRepos) {
    for (const source of [path.join(root, owner, `${repo}+worktrees`, '.bare'), path.join(root, owner, repo)]) {
      const reason = candidateProblem(root, source, roots)
      if (reason === undefined) sources.push({ source, targets })
      else if (reason !== null) skipped.push({ source, reason })
    }
  }
  return { sources, skipped }
}

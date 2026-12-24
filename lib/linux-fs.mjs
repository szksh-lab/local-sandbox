// Linux: the mounts of the sandbox, from what must be hidden (denyRead), what
// is shown in it (claudeReadable) and what the sandbox writes.
//
// bubblewrap hides a path by mounting over the file that is there when the
// sandbox starts. A file replaced or made later would be seen. So the
// directories holding hidden paths, up to the home directory, are not shown
// themselves ("expanded"): the sandbox gets an empty read-only directory with
// the other entries mounted in it. What is made there later stays unseen.
// Outside the home directory that is not done: what is there at the start is
// covered, and a warning tells that a replacement would be seen.
import fs from 'node:fs'
import path from 'node:path'
import { realpathLoose } from './config.mjs'

const MAX_LINKS = 40

export function isUnderOrSame(p, root) {
  return p === root || p.startsWith(root === '/' ? '/' : `${root}/`)
}

function lstat(p) {
  try {
    return fs.lstatSync(p)
  } catch {
    return undefined
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

// The way to p: every symlink on it, by the place it is really in, and where
// it ends (a place that may not exist).
export function wayTo(p) {
  const links = []
  let cur = '/'
  let rest = p.split('/').filter(Boolean)
  while (rest.length > 0) {
    const [seg, ...after] = rest
    rest = after
    if (seg === '..') {
      cur = path.dirname(cur)
      continue
    }
    if (seg === '.') continue
    const next = path.join(cur, seg)
    if (!lstat(next)?.isSymbolicLink()) {
      cur = next
      continue
    }
    if (links.length >= MAX_LINKS) throw new Error(`${p} has too many symlinks`)
    const target = fs.readlinkSync(next)
    links.push({ path: next, target })
    if (target.startsWith('/')) cur = '/'
    rest = [...target.split('/').filter(Boolean), ...rest]
  }
  return { links, real: cur }
}

// home: the home directory. hidden: paths to hide. optional: directories to
// hide if they exist, without a warning. readable: paths to show even in
// hidden ones. writable: directories the sandbox writes (they exist).
//
// Returns
//   denyRead, allowRead, allowWrite: for srt
//   shown: the paths of allowRead as they are
//   dirs: the expanded directories (they exist even if nothing is in them)
//   symlinks: [{ path, target }] to make in the sandbox. srt does not show a
//     symlink pointing out of the directory it is in. What it points to is
//     hidden or not by its own path.
//   readOnly: the outermost hidden directories, to make read-only
//   entries: the number of entries mounted in each expanded directory
//   warnings, and visible(p): whether the sandbox sees the path p
export function linuxFilesystem({ home, hidden, optional = [], readable = [], writable = [] }) {
  const realHome = realpathLoose(home)
  const warnings = []
  const writes = [...new Set(writable.map(realpathLoose))]
  const hide = new Set()
  const outside = new Set()
  const expanded = new Set([realHome])

  const expandTo = (p) => {
    for (let d = path.dirname(p); isUnderOrSame(d, realHome); d = path.dirname(d)) expanded.add(d)
  }
  const inWritten = (p) => writes.some((w) => isUnderOrSame(p, w))

  for (const h of hidden) {
    const { links, real } = wayTo(h)
    if (isUnderOrSame(realHome, real)) throw new Error(`denyRead: ${h} contains the home directory`)
    // The symlink itself, and where it leads. The symlinks on the way to its
    // directory only lead there.
    const name = path.join(wayTo(path.dirname(h)).real, path.basename(h))
    const from = links.findIndex((l) => l.path === name)
    for (const p of [...(from === -1 ? [] : links.slice(from).map((l) => l.path)), real]) {
      if (isUnderOrSame(p, realHome) && !inWritten(p)) {
        hide.add(p)
        expandTo(p)
        continue
      }
      // A symlink outside shows only where it leads, which is hidden.
      if (p !== real) continue
      const dir = isDir(p)
      ;(dir ? outside : hide).add(p)
      const what = dir ? 'is a directory' : lstat(p) ? 'is a file' : 'does not exist'
      warnings.push(`denyRead: ${h}: ${p === h ? 'it' : p} ${what} outside the home directory, or in a place the sandbox writes: if it is ${lstat(p) ? 'replaced' : 'made'} while the sandbox runs, the sandbox can read it`)
    }
  }
  for (const d of optional) if (isDir(d)) outside.add(realpathLoose(d))
  for (const w of writes) if (isUnderOrSame(w, realHome)) expandTo(w)

  const symlinks = new Map()
  const allowRead = new Set()
  const entries = new Map()
  const inHidden = (p) => isUnderOrSame(p, realHome) || [...outside].some((d) => isUnderOrSame(p, d))

  // Shows the entry p, or what may be shown of it. The entries of a directory
  // are read once, here: one made after it is unseen.
  const show = (p) => {
    if (hide.has(p) || outside.has(p) || writes.includes(p)) return
    const st = lstat(p)
    if (!st) return
    if (st.isSymbolicLink()) {
      try {
        symlinks.set(p, fs.readlinkSync(p))
      } catch {}
      return
    }
    // Unix sockets cannot be used in the sandbox.
    if (st.isSocket()) return
    if (expanded.has(p) && st.isDirectory()) {
      showEntries(p)
      return
    }
    allowRead.add(p)
    const dir = path.dirname(p)
    entries.set(dir, (entries.get(dir) ?? 0) + 1)
  }
  const showEntries = (dir) => {
    let names
    try {
      names = fs.readdirSync(dir)
    } catch (e) {
      warnings.push(`cannot read ${dir} (${e.code}): the sandbox does not see what is in it`)
      return
    }
    for (const name of names) show(path.join(dir, name))
  }
  showEntries(realHome)

  // What is shown or written in hidden directories, and the symlinks on the
  // way to it (~/.claude may be one), which hidden directories do not show.
  for (const p of [...readable, ...writable]) {
    const { links } = wayTo(p)
    const name = path.join(wayTo(path.dirname(p)).real, path.basename(p))
    for (const l of links) if (l.path !== name && inHidden(l.path)) symlinks.set(l.path, l.target)
    if (readable.includes(p) && inHidden(name)) show(name)
  }

  // Not those in a place shown or written as a whole: they are there already.
  const shown = [...allowRead, ...writes]
  for (const p of symlinks.keys()) if (shown.some((d) => isUnderOrSame(p, d))) symlinks.delete(p)

  const covers = [realHome, ...outside]
  const readOnly = covers.filter((d) => !covers.some((o) => o !== d && isUnderOrSame(d, o)))
  const literal = (p) => ({ path: p, literal: true })

  const visible = (p) => {
    const { real } = wayTo(p)
    for (let d = real; ; d = path.dirname(d)) {
      if (writes.includes(d) || allowRead.has(d)) return true
      if (hide.has(d) || outside.has(d)) return false
      if (expanded.has(d)) return d === real
      if (d === '/') return true
    }
  }

  return {
    denyRead: [...new Set([...covers, ...expanded, ...hide])].map(literal),
    allowRead: [...allowRead].map(literal),
    shown: [...allowRead],
    allowWrite: writes,
    dirs: [...expanded].filter((d) => !hide.has(d) && isDir(d)),
    symlinks: [...symlinks].map(([p, target]) => ({ path: p, target })),
    readOnly,
    entries,
    warnings,
    visible,
  }
}

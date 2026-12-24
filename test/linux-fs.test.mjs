import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { linuxFilesystem, wayTo } from '../lib/linux-fs.mjs'
import { makeTmpdir } from './tmpdir.mjs'

// A tree: { name: 'content' | { link: 'target' } | { dir... } }.
function make(dir, tree) {
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, v] of Object.entries(tree)) {
    const p = path.join(dir, name)
    if (typeof v === 'string') fs.writeFileSync(p, v)
    else if (typeof v.link === 'string') fs.symlinkSync(v.link, p)
    else make(p, v)
  }
}

function setup(tree, { hidden = [], readable = [], writable = [], optional = [], outside = {} } = {}) {
  const root = fs.realpathSync(makeTmpdir('linux-fs-'))
  const home = path.join(root, 'home')
  make(home, tree)
  make(path.join(root, 'out'), outside)
  const abs = (p) => (p.startsWith('/') ? path.join(root, p) : path.join(home, p))
  const r = linuxFilesystem({ home, hidden: hidden.map(abs), readable: readable.map(abs), writable: writable.map(abs), optional: optional.map(abs) })
  const rel = (p) => (p === home ? '~' : p.startsWith(`${home}/`) ? p.slice(home.length + 1) : p.slice(root.length))
  return {
    home,
    root,
    abs,
    r,
    deny: r.denyRead.map((e) => rel(e.path)).sort(),
    allow: r.allowRead.map((e) => rel(e.path)).sort(),
    links: Object.fromEntries(r.symlinks.map((l) => [rel(l.path), l.target])),
    dirs: r.dirs.map(rel).sort(),
    readOnly: r.readOnly.map(rel).sort(),
    visible: (p) => r.visible(abs(p)),
  }
}

test('the parents of a hidden path are not shown as a whole, and their other entries are', () => {
  const t = setup({ '.ssh': { id: 'x' }, '.config': { gh: { h: 'x' }, git: { config: 'x' } }, work: { a: 'x' }, f: 'x' }, { hidden: ['.ssh', '.config/gh', '.netrc'] })
  assert.deepEqual(t.allow, ['.config/git', 'f', 'work'])
  assert.deepEqual(t.deny, ['.config', '.config/gh', '.netrc', '.ssh', '~'])
  assert.deepEqual(t.dirs, ['.config', '~'])
  assert.deepEqual(t.readOnly, ['~'])
  assert.deepEqual(t.r.warnings, [])
  assert.deepEqual([...t.r.entries.values()].sort(), [1, 2])
  for (const p of ['work', 'work/a', 'work/later', '.config', '.config/git/config', '/out', '/']) assert.equal(t.visible(p), true, p)
  for (const p of ['.ssh', '.ssh/id', '.netrc', '.config/gh', '.config/later', 'later']) assert.equal(t.visible(p), false, p)
})

test('symlinks in those directories are made again, but not the hidden ones', () => {
  const t = setup(
    { repos: { link: '../out/repos' }, '.gitconfig': { link: '.config/git/config' }, '.config': { gh: 'x', git: { config: 'x' } }, '.aws': { link: 'dot/aws' }, dot: { aws: { c: 'x' }, vimrc: 'x' }, alias: { link: '.aws' } },
    { hidden: ['.aws', '.config/gh'], outside: { repos: { r: 'x' } } },
  )
  assert.deepEqual(t.links, { repos: '../out/repos', '.gitconfig': '.config/git/config', alias: '.aws' })
  // Where the hidden symlink leads is hidden, by any name.
  assert.deepEqual(t.allow, ['.config/git', 'dot/vimrc'])
  assert.ok(t.deny.includes('dot/aws') && t.deny.includes('.aws'))
  assert.equal(t.visible('alias/c'), false)
  assert.equal(t.visible('repos/r'), true)
})

test('a hidden path in a symlinked directory is hidden where it is', () => {
  const t = setup({ '.config': { link: 'dot/config' }, dot: { config: { gh: 'x', git: 'x' }, other: 'x' } }, { hidden: ['.config/gh'] })
  assert.deepEqual(t.allow, ['dot/config/git', 'dot/other'])
  assert.deepEqual(t.links, { '.config': 'dot/config' })
  assert.equal(t.visible('.config/gh'), false)
})

test('hidden paths leading out of the home directory: what is there is hidden, and a warning is given', () => {
  const t = setup({ '.aws': { link: '../out/aws' }, '.netrc': { link: '../out/netrc' }, '.kube': { link: '../out/none' } }, { hidden: ['.aws', '.netrc', '.kube'], outside: { aws: { c: 'x' }, netrc: 'x' } })
  assert.deepEqual(t.links, {})
  assert.deepEqual(t.readOnly, ['/out/aws', '~'])
  assert.ok(t.deny.includes('/out/netrc'))
  assert.equal(t.r.warnings.length, 3)
  assert.match(t.r.warnings[0], /\.aws: .*\/out\/aws is a directory outside the home directory.*replaced/)
  assert.match(t.r.warnings[1], /\.netrc: .*\/out\/netrc is a file outside the home directory.*replaced/)
  assert.match(t.r.warnings[2], /\.kube: .*\/out\/none does not exist outside the home directory.*made/)
})

test('places written are not covered by a read-only mount of a parent', () => {
  const t = setup({ '.local': { share: { app: { claude: { f: 'x' }, other: 'x' }, x: 'x' }, state: { log: 'x' } } }, { writable: ['.local/share/app/claude'] })
  assert.deepEqual(t.r.allowWrite.map((p) => path.relative(t.home, p)), ['.local/share/app/claude'])
  assert.deepEqual(t.allow, ['.local/share/app/other', '.local/share/x', '.local/state'])
  assert.deepEqual(t.dirs, ['.local', '.local/share', '.local/share/app', '~'])
  assert.equal(t.visible('.local/share/app/claude/new'), true)
})

test('a place written through a symlink is written where it is', () => {
  const t = setup({ '.local': { link: '../out/local' } }, { writable: ['.local/app'], outside: { local: { app: {} } } })
  assert.deepEqual(t.r.allowWrite, [path.join(t.root, 'out/local/app')])
  assert.deepEqual(t.links, { '.local': '../out/local' })
})

test('a hidden path in a place written is covered there, and warned about', () => {
  const t = setup({ w: { secret: { s: 'x' }, a: 'x' } }, { hidden: ['w/secret', 'w/none'], writable: ['w'] })
  assert.deepEqual(t.readOnly, ['~'])
  assert.ok(t.deny.includes('w/secret'))
  assert.equal(t.r.warnings.length, 2)
  assert.equal(t.visible('w/secret/s'), false)
  assert.equal(t.visible('w/a'), true)
})

test('readable entries of a hidden directory are shown, symlinks as symlinks', () => {
  const t = setup(
    { '.claude': { 'CLAUDE.md': { link: '../dot/CLAUDE.md' }, skills: { a: 'x' }, '.credentials.json': 'x', plugins: { cache: { p: 'x' }, private: 'x' } }, dot: { 'CLAUDE.md': 'x' } },
    { hidden: ['.claude'], readable: ['.claude/CLAUDE.md', '.claude/skills', '.claude/plugins/cache', '.claude/missing'] },
  )
  assert.deepEqual(t.allow, ['.claude/plugins/cache', '.claude/skills', 'dot'])
  assert.deepEqual(t.links, { '.claude/CLAUDE.md': '../dot/CLAUDE.md' })
  assert.equal(t.visible('.claude/.credentials.json'), false)
  assert.equal(t.visible('.claude/plugins/private'), false)
  assert.equal(t.visible('.claude/skills/a'), true)
})

test('readable entries are reached when the hidden directory is a symlink', () => {
  const t = setup({ '.claude': { link: 'dot/claude' }, dot: { claude: { skills: { a: 'x' }, secret: 'x' } } }, { hidden: ['.claude'], readable: ['.claude/skills'] })
  assert.deepEqual(t.allow, ['dot/claude/skills'])
  assert.deepEqual(t.links, { '.claude': 'dot/claude' })
  assert.equal(t.visible('.claude/skills/a'), true)
  assert.equal(t.visible('.claude/secret'), false)
})

test('a hidden path in a readable entry stays hidden', () => {
  const t = setup({ '.claude': { skills: { a: 'x', secret: 'x' } } }, { hidden: ['.claude', '.claude/skills/secret'], readable: ['.claude/skills'] })
  assert.deepEqual(t.allow, ['.claude/skills/a'])
})

test('names with pattern characters are names', () => {
  const t = setup({ '.s*': 'x', 'a[1]': 'x', '.ssh': { id: 'x' } }, { hidden: ['.ssh'] })
  assert.deepEqual(t.allow, ['.s*', 'a[1]'])
  assert.ok([...t.r.allowRead, ...t.r.denyRead].every((e) => e.literal === true))
})

test('optional directories are hidden only if they exist, without a warning', () => {
  const t = setup({}, { optional: ['/out/media', '/out/none'], outside: { media: { usb: {} } } })
  assert.deepEqual(t.readOnly, ['/out/media', '~'])
  assert.deepEqual(t.r.warnings, [])
  assert.equal(t.visible('/out/media/usb'), false)
})

test('only the outermost hidden directories are made read-only', () => {
  const t = setup({}, { hidden: ['/out/a', '/out/a/b'], outside: { a: { b: {} } } })
  assert.deepEqual(t.readOnly, ['/out/a', '~'])
})

test('hiding a parent of the home directory is refused', () => {
  assert.throws(() => setup({}, { hidden: ['/'] }), /contains the home directory/)
})

test('wayTo follows .. after a symlink as the OS does, and stops at loops', () => {
  const root = fs.realpathSync(makeTmpdir('way-'))
  make(root, { a: { b: { c: 'x' } }, l: { link: 'a/b' }, loop: { link: 'loop' } })
  assert.equal(wayTo(`${root}/l/../b/c`).real, `${root}/a/b/c`)
  assert.throws(() => wayTo(`${root}/loop`), /too many symlinks/)
})

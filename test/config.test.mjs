import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { EMPTY_HISTORY, extraWriteRules, historyErrors, historyPath, installHistoryErrors, loadConfig, mergeConfig, mergeHistory, oauthCallbackPort, parseHistory, placesOf, resolveExtraWrite, scanExtraWrite, staticErrors, targetsOverlap, userConfigPath, withHistory, writablePlace, writablePlaceError, writablePlaces, writableRoots } from '../lib/config.mjs'
import { ReplacedError } from '../lib/replace.mjs'
import { filteredPath } from '../lib/values.mjs'
import { makeTmpdir } from './tmpdir.mjs'

const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function tmpHome() {
  return fs.realpathSync(makeTmpdir('sbx-config-'))
}

function writeUser(home, obj) {
  const p = path.join(home, '.config/local-sandbox/config.json')
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify(obj))
  return p
}

test('the user config is under XDG_CONFIG_HOME when it is absolute', () => {
  assert.equal(userConfigPath({ XDG_CONFIG_HOME: '/x' }, '/h'), '/x/local-sandbox/config.json')
  assert.equal(userConfigPath({ XDG_CONFIG_HOME: 'rel' }, '/h'), '/h/.config/local-sandbox/config.json')
  assert.equal(userConfigPath({}, '/h'), '/h/.config/local-sandbox/config.json')
})

test('arrays are appended, other keys replaced', () => {
  const m = mergeConfig({ allowedDomains: ['a'], orgs: ['x'], denyRead: ['~/.aws'] }, { allowedDomains: ['b'], orgs: ['y'] })
  assert.deepEqual(m, { allowedDomains: ['a', 'b'], orgs: ['y'], denyRead: ['~/.aws'] })
})

test('the defaults load without a user config', () => {
  const home = tmpHome()
  const { config } = loadConfig({ srcDir, home, env: {} })
  assert.ok(config.allowedDomains.includes('github.com'))
  assert.deepEqual(config.outerRepos, [])
})

test('unknown keys in the user config fail', () => {
  const home = tmpHome()
  writeUser(home, { tasksDir: '~/x' })
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), /unknown keys tasksDir/)
})

test('a user config in a place the sandbox writes fails', () => {
  const home = tmpHome()
  const xdg = path.join(home, '.local/share/local-sandbox/xdg')
  fs.mkdirSync(path.join(xdg, 'local-sandbox'), { recursive: true })
  fs.writeFileSync(path.join(xdg, 'local-sandbox/config.json'), '{}')
  assert.throws(() => loadConfig({ srcDir, home, env: { XDG_CONFIG_HOME: xdg } }), /sandbox can write/)
})

test('a user config through a symlink in a place the sandbox writes fails, even if it is missing', () => {
  const home = tmpHome()
  const share = path.join(home, '.local/share/local-sandbox')
  fs.mkdirSync(path.join(home, 'safe/local-sandbox'), { recursive: true })
  fs.writeFileSync(path.join(home, 'safe/local-sandbox/config.json'), '{}')
  fs.mkdirSync(share, { recursive: true })
  fs.symlinkSync(path.join(home, 'safe'), path.join(share, 'xdg'))
  const xdg = path.join(share, 'xdg')
  assert.throws(() => loadConfig({ srcDir, home, env: { XDG_CONFIG_HOME: xdg } }), (e) => e.message.includes(`${xdg}/local-sandbox/config.json goes through ${share}, which the sandbox can write`))
  // Missing: the sandbox could have removed it after it was read.
  fs.rmSync(path.join(home, 'safe/local-sandbox/config.json'))
  assert.throws(() => loadConfig({ srcDir, home, env: { XDG_CONFIG_HOME: xdg } }), /goes through .*, which the sandbox can write/)
  assert.throws(() => loadConfig({ srcDir, home, env: { XDG_CONFIG_HOME: path.join(share, 'none') } }), /goes through .*, which the sandbox can write/)
})

test('caCerts and claudePath through a symlink in a place the sandbox writes fail', () => {
  const home = tmpHome()
  const share = path.join(home, '.local/share/local-sandbox')
  fs.mkdirSync(path.join(home, 'safe'), { recursive: true })
  fs.writeFileSync(path.join(home, 'safe/ca.pem'), '')
  fs.writeFileSync(path.join(home, 'safe/claude'), '')
  fs.mkdirSync(share, { recursive: true })
  fs.symlinkSync(path.join(home, 'safe'), path.join(share, 'a'))
  writeUser(home, { caCerts: [{ path: '~/.local/share/local-sandbox/a/ca.pem' }], claudePath: '~/.local/share/local-sandbox/a/claude' })
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), (e) =>
    e.message.includes(`caCerts[0]: ${share}/a/ca.pem goes through ${share}, which the sandbox can write`) &&
    e.message.includes(`claudePath: ${share}/a/claude goes through ${share}, which the sandbox can write`))
  writeUser(home, { caCerts: [{ path: '~/safe/ca.pem' }], claudePath: '~/safe/claude' })
  assert.doesNotThrow(() => loadConfig({ srcDir, home, env: {} }))
})

test('extraWrite patterns are restricted', () => {
  const bad = ['**/*.md', '.github/*.md', 'a/../b.md', '/abs.md', 'a?.md', 'a//b.md', '']
  for (const f of bad) {
    assert.ok(staticErrors({ extraWrite: [{ dir: '/d', files: [f] }] }).length > 0, f)
  }
  assert.deepEqual(staticErrors({ extraWrite: [{ dir: '~/d', files: ['*/*.md', '*/task.yaml'] }] }), [])
  assert.ok(staticErrors({ extraWrite: [{ dir: '/d*', files: ['*.md'] }] }).length > 0)
  assert.ok(staticErrors({ extraWrite: [{ dir: 'rel', files: ['*.md'] }] }).length > 0)
})

test('extraWrite dirs in the sandbox places, under a dot segment, or in a git dir fail', () => {
  const home = tmpHome()
  for (const dir of ['~/.local/share/local-sandbox/x', '~/.local/state/local-sandbox', '~/.hidden/tasks']) {
    writeUser(home, { extraWrite: [{ dir, files: ['*.md'] }] })
    assert.throws(() => loadConfig({ srcDir, home, env: {} }), /extraWrite/, dir)
  }
  const gitDir = path.join(home, 'repo.git')
  fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true })
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
  writeUser(home, { extraWrite: [{ dir: '~/repo.git/info', files: ['*.md'] }] })
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), /git dir/)
})

// A = ~/notes with *.md, and B as given. Returns the error message of
// loadConfig, or undefined when it loads.
function overlapLoad(home, b, a = { dir: '~/notes', files: ['*.md'] }) {
  fs.mkdirSync(path.join(home, 'notes'), { recursive: true })
  writeUser(home, { extraWrite: [a, b] })
  try {
    loadConfig({ srcDir, home, env: {} })
    return undefined
  } catch (e) {
    return e.message
  }
}

test('extraWrite dirs going through a place another entry lets the sandbox write fail', () => {
  const cases = [
    ['~/notes/x.md', () => {}],
    ['~/notes/x.md', (home) => fs.mkdirSync(path.join(home, 'notes/x.md'))],
    ['~/notes/x.md', (home) => fs.mkdirSync(path.join(home, 'outside')) || fs.symlinkSync(path.join(home, 'outside'), path.join(home, 'notes/x.md'))],
    ['~/notes/x.md/sub', () => {}],
    ['~/notes/X.MD', () => {}],
  ]
  for (const [dir, setup] of cases) {
    const home = tmpHome()
    fs.mkdirSync(path.join(home, 'notes'))
    setup(home)
    const msg = overlapLoad(home, { dir, files: ['*'] })
    assert.match(msg ?? '', /goes through .*notes\/x\.md, which the sandbox can write \(extraWrite dir ~\/notes, files \*\.md\)/i, dir)
  }
})

test('extraWrite dirs reached through an outside symlink into another entry fail', () => {
  for (const setup of [
    () => {},
    (home) => fs.mkdirSync(path.join(home, 'notes/x.md')),
    (home) => fs.symlinkSync('x.md', path.join(home, 'notes/x.md')),
  ]) {
    const home = tmpHome()
    fs.mkdirSync(path.join(home, 'notes'))
    setup(home)
    fs.symlinkSync(path.join(home, 'notes/x.md'), path.join(home, 'link'))
    assert.match(overlapLoad(home, { dir: '~/link', files: ['*'] }) ?? '', new RegExp(`dir ~/link goes through ${home}/notes/x.md,`))
  }
  // A relative target with ./ and an empty segment.
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.symlinkSync('./notes//x.md', path.join(home, 'link'))
  assert.match(overlapLoad(home, { dir: '~/link', files: ['*'] }) ?? '', new RegExp(`goes through ${home}/notes/x.md,`))
})

test('.. after a missing step or a dangling symlink is one step up', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  assert.match(overlapLoad(home, { dir: `${home}/notes/missing/../x.md/sub`, files: ['*'] }) ?? '', /goes through .*notes\/x\.md,/)
  const home2 = tmpHome()
  fs.mkdirSync(path.join(home2, 'notes'))
  fs.symlinkSync(path.join(home2, 'notes/none'), path.join(home2, 'd'))
  assert.match(overlapLoad(home2, { dir: `${home2}/d/../x.md`, files: ['*'] }) ?? '', /goes through .*notes\/x\.md,/)
})

test('extraWrite dirs that do not overlap load', () => {
  const home = tmpHome()
  assert.equal(overlapLoad(home, { dir: '~/notes/tasks', files: ['*.md'] }), undefined)
  assert.equal(overlapLoad(home, { dir: '~/notes', files: ['*/*.md'] }), undefined)
  const home2 = tmpHome()
  assert.equal(overlapLoad(home2, { dir: '~/notes/tasks', files: ['*'] }, { dir: '~/notes', files: ['*/*.md'] }), undefined)
  assert.match(overlapLoad(home2, { dir: '~/notes/tasks/a.md', files: ['*'] }, { dir: '~/notes', files: ['*/*.md'] }) ?? '', /files \*\/\*\.md/)
})

test('extraWrite dirs going through the sandbox directories fail', () => {
  const home = tmpHome()
  const share = path.join(home, '.local/share/local-sandbox')
  fs.mkdirSync(share, { recursive: true })
  fs.mkdirSync(path.join(home, 'outside'))
  fs.symlinkSync(path.join(home, 'outside'), path.join(share, 'link'))
  writeUser(home, { extraWrite: [{ dir: '~/.local/share/local-sandbox/link', files: ['*'] }] })
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), (e) => e.message.includes(`goes through ${share}, which the sandbox can write (the sandbox's directories)`) && !e.message.includes('is in the sandbox'))
  // ~/.claude/debug, reached through an outside symlink.
  const home2 = tmpHome()
  fs.mkdirSync(path.join(home2, '.claude/debug'), { recursive: true })
  fs.symlinkSync(path.join(home2, '.claude/debug/x'), path.join(home2, 'link'))
  writeUser(home2, { extraWrite: [{ dir: '~/link', files: ['*'] }] })
  assert.throws(() => loadConfig({ srcDir, home: home2, env: {} }), /goes through .*\.claude\/debug, which the sandbox can write \(the sandbox's directories\)/)
  // When the target exists, its real path is in the sandbox's directories.
  fs.mkdirSync(path.join(home2, '.claude/debug/x'))
  assert.throws(() => loadConfig({ srcDir, home: home2, env: {} }), (e) => e.message.includes('has a segment starting with "."') && e.message.includes("is in the sandbox's or the launcher's directories") && !e.message.includes('goes through'))
  // A real path in the sandbox directories gets only the old message.
  const home3 = tmpHome()
  writeUser(home3, { extraWrite: [{ dir: '~/.local/share/local-sandbox/x', files: ['*'] }] })
  assert.throws(() => loadConfig({ srcDir, home: home3, env: {} }), (e) => e.message.includes('is in the sandbox') && !e.message.includes('goes through'))
})

// The data volume's name of a tmp home, when the system has one (macOS).
function dataVolumeName(home) {
  const alias = path.join('/System/Volumes/Data', home)
  return fs.existsSync(alias) ? alias : undefined
}

const DATA_VOLUME_MESSAGE = /goes through \/System\/Volumes\/Data, the data volume's other name/

test('extraWrite dirs going through the data volume fail', { skip: !dataVolumeName(tmpHome()) && 'no /System/Volumes/Data' }, () => {
  const outside = (home) => {
    fs.mkdirSync(path.join(home, 'outside'))
    fs.symlinkSync(path.join(home, 'outside'), path.join(home, 'notes/x.md'))
  }
  const cases = [
    ['B written with the data volume', (alias) => `${alias}/notes/x.md`, () => {}],
    ['B as a directory', (alias) => `${alias}/notes/x.md`, (home) => fs.mkdirSync(path.join(home, 'notes/x.md'))],
    ['B replaced with an outside symlink', (alias) => `${alias}/notes/x.md`, outside],
    ['B not overlapping A', (alias) => `${alias}/other`, () => {}],
    ['B in lower case', (alias) => `${alias.replace('/System/Volumes/Data', '/system/volumes/data')}/notes/x.md`, () => {}],
    ['B through a symlink to the data volume', () => '~/link/x.md', (home, alias) => fs.symlinkSync(`${alias}/notes`, path.join(home, 'link'))],
  ]
  for (const [name, dir, setup] of cases) {
    const home = tmpHome()
    const alias = dataVolumeName(home)
    fs.mkdirSync(path.join(home, 'notes'))
    setup(home, alias)
    const msg = overlapLoad(home, { dir: dir(alias), files: ['*'] }) ?? ''
    assert.match(msg, DATA_VOLUME_MESSAGE, name)
    assert.doesNotMatch(msg, /which the sandbox can write/, name)
  }
  // A written with the data volume: A is refused. (B may be reported too: the
  // realpath of Bun gives the usual name of A, that of Node does not.)
  const home = tmpHome()
  const msg = overlapLoad(home, { dir: '~/notes/x.md', files: ['*'] }, { dir: `${dataVolumeName(home)}/notes`, files: ['*.md'] }) ?? ''
  assert.match(msg, new RegExp(`dir ${dataVolumeName(home)}/notes goes through /System/Volumes/Data,`))
  // The sandbox's directories written with the data volume. With the realpath
  // of Bun they are refused by their usual name.
  const home2 = tmpHome()
  writeUser(home2, { extraWrite: [{ dir: '/System/Volumes/Data/private/tmp/claude/x', files: ['*'] }] })
  assert.throws(() => loadConfig({ srcDir, home: home2, env: {} }), (e) => DATA_VOLUME_MESSAGE.test(e.message) || /is in the sandbox's or the launcher's directories/.test(e.message))
})

test('a place the sandbox can write before the data volume is reported first', { skip: !dataVolumeName(tmpHome()) && 'no /System/Volumes/Data' }, () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, 'outside'))
  fs.symlinkSync(`${dataVolumeName(home)}/outside`, path.join(home, 'notes/x.md'))
  const msg = overlapLoad(home, { dir: '~/notes/x.md/sub', files: ['*'] }) ?? ''
  assert.match(msg, /goes through .*notes\/x\.md, which the sandbox can write/)
  assert.doesNotMatch(msg, DATA_VOLUME_MESSAGE)
})

test('writablePlace finds a way through the data volume, by its spelling', () => {
  // By the spelling alone, so this runs where /System/Volumes/Data is missing too.
  const d = tmpHome()
  const w = path.join(d, 'w')
  fs.mkdirSync(w)
  const dv = '/System/Volumes/Data'
  assert.deepEqual(writablePlace(`${dv}${w}/helper`, [w]), { place: dv, dataVolume: true })
  assert.deepEqual(writablePlace(dv, [w]), { place: dv, dataVolume: true })
  assert.equal(writablePlace(`${d}/missing${dv}/x`, [w]), undefined)
  assert.equal(writablePlace(`${dv}X/y`, [w]), undefined)
  assert.equal(writablePlace('/system/volumes/data/x', [w]).dataVolume, true)
  // A symlink to the data volume, dangling or not.
  fs.symlinkSync(`${dv}${w}/helper`, path.join(d, 'helper'))
  assert.equal(writablePlace(path.join(d, 'helper'), [w]).dataVolume, true)
  assert.match(writablePlaceError(path.join(d, 'helper'), [w]), new RegExp(`^${d}/helper ${DATA_VOLUME_MESSAGE.source}`))
  // The first place on the way decides: a place the sandbox can write before
  // the data volume is reported as such.
  fs.symlinkSync(`${dv}${d}/outside`, path.join(w, 'link'))
  assert.deepEqual(writablePlace(path.join(w, 'link/gpg'), [w]), { place: w, root: w })
})

test('claudePath, caCerts and the user config through the data volume fail', () => {
  const home = tmpHome()
  const dv = `/System/Volumes/Data${home}`
  fs.mkdirSync(path.join(home, 'safe'))
  fs.symlinkSync(`${dv}/safe`, path.join(home, 'link'))
  writeUser(home, { caCerts: [{ path: `${dv}/safe/ca.pem` }], claudePath: '~/link/claude' })
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), (e) =>
    e.message.includes(`caCerts[0]: ${dv}/safe/ca.pem goes through /System/Volumes/Data, the data volume's other name`) &&
    e.message.includes(`claudePath: ${home}/link/claude goes through /System/Volumes/Data, the data volume's other name`))
  writeUser(home, { caCerts: [{ path: '~/safe/ca.pem' }], claudePath: '~/safe/claude' })
  assert.doesNotThrow(() => loadConfig({ srcDir, home, env: {} }))
  // The user config itself, missing or not.
  assert.throws(() => loadConfig({ srcDir, home, env: { XDG_CONFIG_HOME: `${dv}/.config` } }), DATA_VOLUME_MESSAGE)
})

test('extraWrite dirs with too many symlinks fail', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'end'))
  let prev = path.join(home, 'end')
  for (let i = 0; i < 41; i++) {
    const l = path.join(home, `l${i}`)
    fs.symlinkSync(prev, l)
    prev = l
  }
  writeUser(home, { extraWrite: [{ dir: prev, files: ['*'] }] })
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), /follows too many symlinks/)
  // A loop is followed until the limit too.
  const home2 = tmpHome()
  fs.symlinkSync('b', path.join(home2, 'a'))
  fs.symlinkSync('a', path.join(home2, 'b'))
  writeUser(home2, { extraWrite: [{ dir: '~/a/sub', files: ['*'] }] })
  assert.throws(() => loadConfig({ srcDir, home: home2, env: {} }), /follows too many symlinks/)
})

test('the real dir of an extraWrite entry is one of its places', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'real/tasks'), { recursive: true })
  fs.symlinkSync(path.join(home, 'real'), path.join(home, 'link'))
  fs.symlinkSync('/nonexistent/q', path.join(home, 'dangling'))
  fs.symlinkSync('self', path.join(home, 'self'))
  fs.symlinkSync('real/../real/tasks', path.join(home, 'dots'))
  for (const dir of ['~/link/tasks', '~/link/tasks/missing/x', '~/dangling/sub', '~/self/sub', '~/dots', `${home}/link/../real/tasks`]) {
    const config = resolveExtraWrite({ extraWrite: [{ dir, files: ['*'] }] }, home)
    const { places } = placesOf(dir.startsWith('~/') ? path.join(home, dir.slice(2)) : dir)
    assert.ok(places.includes(config.extraWrite[0].realDir), `${dir}: ${config.extraWrite[0].realDir} not in ${places.join(' ')}`)
  }
})

test('extraWrite dirs are resolved to their real paths', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'real/tasks'), { recursive: true })
  fs.symlinkSync(path.join(home, 'real'), path.join(home, 'link'))
  const config = resolveExtraWrite({ extraWrite: [{ dir: '~/link/tasks', files: ['*/*.md'] }] }, home)
  assert.equal(config.extraWrite[0].realDir, `${home}/real/tasks`)
  const rules = extraWriteRules(config)
  assert.deepEqual(rules.allow, [`${home}/real/tasks/*/*.md`])
  assert.deepEqual(rules.deny, [`${home}/real/tasks/**/.*`])
})

test('scanExtraWrite removes symlinks and reports wildcard names and matching directories', () => {
  const home = tmpHome()
  const dir = path.join(home, 'tasks')
  fs.mkdirSync(path.join(dir, 'a/b.md'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'w*'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'a/ok.md'), '')
  fs.symlinkSync('/etc', path.join(dir, 'link'))
  fs.symlinkSync('/etc/hosts', path.join(dir, 'a/l.md'))
  const warnings = []
  const problems = scanExtraWrite(resolveExtraWrite({ extraWrite: [{ dir, files: ['*/*.md'] }] }, home), (m) => warnings.push(m))
  assert.equal(warnings.length, 2)
  assert.ok(!fs.existsSync(path.join(dir, 'link')) && !fs.existsSync(path.join(dir, 'a/l.md')))
  assert.deepEqual(problems.sort(), [`${dir}/a/b.md is a directory matching */*.md`, `${dir}/w* has *, ?, [ or ] in its name`])
})

const lexists = (p) => {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

// dir/x.md is a directory when dir is read, and is replaced with a symlink to
// an outside directory before the walk enters it.
function swapSetup() {
  const home = tmpHome()
  const dir = path.join(home, 'tasks')
  const outside = path.join(home, 'outside')
  fs.mkdirSync(path.join(dir, 'x.md'), { recursive: true })
  fs.mkdirSync(outside)
  fs.symlinkSync('/etc/hosts', path.join(outside, 'keep.md'))
  const config = resolveExtraWrite({ extraWrite: [{ dir, files: ['*/*.md'] }] }, home)
  return { home, dir, outside, config }
}

test('scanExtraWrite does not follow a directory replaced after it was read', () => {
  const { dir, outside, config } = swapSetup()
  const afterReaddir = (abs) => {
    if (abs !== dir) return
    fs.rmdirSync(path.join(dir, 'x.md'))
    fs.symlinkSync(outside, path.join(dir, 'x.md'))
  }
  assert.throws(() => scanExtraWrite(config, () => {}, { hooks: { afterReaddir } }), (e) => e instanceof ReplacedError && e.path === `${dir}/x.md`)
  assert.ok(lexists(path.join(outside, 'keep.md')))
})

test('scanExtraWrite does not follow a directory replaced between its check and entering it', () => {
  const { dir, outside, config } = swapSetup()
  const beforeChdir = (name) => {
    if (name !== 'x.md') return
    fs.renameSync(path.join(dir, 'x.md'), path.join(dir, 'gone'))
    fs.symlinkSync(outside, path.join(dir, 'x.md'))
  }
  assert.throws(() => scanExtraWrite(config, () => {}, { hooks: { beforeChdir } }), ReplacedError)
  assert.ok(lexists(path.join(outside, 'keep.md')))
})

test('scanExtraWrite does not follow dir itself when it became a symlink after start', () => {
  const { dir, outside, config } = swapSetup()
  fs.rmSync(dir, { recursive: true })
  fs.symlinkSync(outside, dir)
  assert.throws(() => scanExtraWrite(config, () => {}), (e) => e instanceof ReplacedError && e.path === dir)
  assert.ok(lexists(path.join(outside, 'keep.md')))
})

test('scanExtraWrite skips what is missing, is not a directory, or cannot be entered', () => {
  const home = tmpHome()
  const file = path.join(home, 'file')
  fs.writeFileSync(file, '')
  const locked = path.join(home, 'locked')
  fs.mkdirSync(path.join(locked, 'a'), { recursive: true })
  fs.symlinkSync('/etc/hosts', path.join(locked, 'a/l.md'))
  fs.chmodSync(locked, 0o000)
  try {
    const config = resolveExtraWrite(
      {
        extraWrite: [
          { dir: path.join(home, 'missing'), files: ['*/*.md'] },
          { dir: file, files: ['*/*.md'] },
          { dir: path.join(file, 'sub'), files: ['*.md'] },
          { dir: locked, files: ['*/*.md'] },
        ],
      },
      home,
    )
    assert.deepEqual(scanExtraWrite(config, () => {}), [])
  } finally {
    fs.chmodSync(locked, 0o700)
  }
  assert.ok(lexists(path.join(locked, 'a/l.md')))
})

test('scanExtraWrite skips a directory that became a file before it is entered', () => {
  const { dir, config } = swapSetup()
  const afterReaddir = (abs) => {
    if (abs !== dir) return
    fs.rmdirSync(path.join(dir, 'x.md'))
    fs.writeFileSync(path.join(dir, 'x.md'), '')
  }
  assert.deepEqual(scanExtraWrite(config, () => {}, { hooks: { afterReaddir } }), [])
})

test('scanExtraWrite skips a dir that was a dangling or looping symlink at start', () => {
  const home = tmpHome()
  fs.symlinkSync(path.join(home, 'nowhere'), path.join(home, 'notes'))
  fs.symlinkSync(path.join(home, 'loop'), path.join(home, 'loop'))
  const config = resolveExtraWrite(
    {
      extraWrite: [
        { dir: path.join(home, 'notes'), files: ['*.md'] },
        { dir: path.join(home, 'loop/sub'), files: ['*.md'] },
      ],
    },
    home,
  )
  assert.deepEqual(scanExtraWrite(config, () => {}), [])
})

test('scanExtraWrite does not remove a symlink replaced with a file after it was read', () => {
  const home = tmpHome()
  const dir = path.join(home, 'tasks')
  fs.mkdirSync(dir)
  fs.symlinkSync('/etc/hosts', path.join(dir, 'l.md'))
  const afterReaddir = () => {
    fs.unlinkSync(path.join(dir, 'l.md'))
    fs.writeFileSync(path.join(dir, 'l.md'), 'keep')
  }
  scanExtraWrite(resolveExtraWrite({ extraWrite: [{ dir, files: ['*.md'] }] }, home), () => {}, { hooks: { afterReaddir } })
  assert.equal(fs.readFileSync(path.join(dir, 'l.md'), 'utf8'), 'keep')
})

test('writableRoots uses the extraWrite dirs resolved at start', () => {
  const home = tmpHome()
  const config = { extraWrite: [{ dir: '/x', files: ['*.md'], realDir: '/resolved/at/start' }] }
  assert.ok(writableRoots(config, home).includes('/resolved/at/start'))
  assert.ok(!writableRoots(config, home).includes('/x'))
})

test('writableRoots counts ~/.claude/debug and ~/.npm/_logs, whatever denyRead and claudeReadable say', () => {
  const home = tmpHome()
  const roots = writableRoots({}, home)
  assert.ok(roots.includes(path.join(home, '.claude/debug')))
  assert.ok(roots.includes(path.join(home, '.npm/_logs')))
  // In them, and through an outside symlink pointing into them.
  fs.mkdirSync(path.join(home, '.claude/debug'), { recursive: true })
  fs.writeFileSync(path.join(home, '.claude/debug/gpg'), '')
  fs.symlinkSync(path.join(home, '.claude/debug/gpg'), path.join(home, 'gpg'))
  assert.equal(writablePlace(path.join(home, '.claude/debug/gpg'), roots).root, path.join(home, '.claude/debug'))
  assert.equal(writablePlace(path.join(home, 'gpg'), roots).root, path.join(home, '.claude/debug'))
  // Missing at start.
  assert.equal(writablePlace(path.join(home, '.npm/_logs/bin/node'), roots).root, path.join(home, '.npm/_logs'))
  assert.equal(writablePlace(path.join(home, '.claude/local/claude'), roots), undefined)
  // PATH drops the directories in them.
  assert.equal(filteredPath(`/usr/bin:${home}/.npm/_logs/bin:${home}/.claude/debug:/bin`, roots), '/usr/bin:/bin')
})

test('writableRoots counts ~/.claude/debug when ~/.claude is a symlink', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'dots/claude/debug'), { recursive: true })
  fs.symlinkSync(path.join(home, 'dots/claude'), path.join(home, '.claude'))
  const roots = writableRoots({}, home)
  assert.ok(roots.includes(path.join(home, 'dots/claude/debug')))
  for (const p of ['.claude/debug/gpg', 'dots/claude/debug/gpg']) {
    assert.equal(writablePlace(path.join(home, p), roots).root, path.join(home, 'dots/claude/debug'))
  }
})

test('outerRepos cannot contain ~/.claude/debug', () => {
  const home = tmpHome()
  writeUser(home, { outerRepos: ['~/.claude'] })
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), /outerRepos: ~\/\.claude .* is in or contains a place the sandbox can write/)
})

test('extraWriteRules and scanExtraWrite need the resolved dirs', () => {
  const config = { extraWrite: [{ dir: '/x', files: ['*.md'] }] }
  assert.throws(() => extraWriteRules(config), /not resolved/)
  assert.throws(() => scanExtraWrite(config, () => {}), /not resolved/)
})

test('setEnv, claudeReadable and outerRepos are checked', () => {
  assert.ok(staticErrors({ setEnv: { BASH_ENV: 'x' } }).length > 0)
  assert.ok(staticErrors({ setEnv: { SBX_REPOS: 'x' } }).length > 0)
  assert.ok(staticErrors({ setEnv: { A: 1 } }).length > 0)
  assert.deepEqual(staticErrors({ setEnv: { GOPRIVATE: 'github.com/x' } }), [])
  assert.ok(staticErrors({ claudeReadable: ['../x'] }).length > 0)
  assert.ok(staticErrors({ claudeReadable: ['/x'] }).length > 0)
  assert.ok(staticErrors({ claudeReadable: ['.'] }).length > 0)
  assert.ok(staticErrors({ claudeReadable: ['./.'] }).length > 0)
  assert.deepEqual(staticErrors({ claudeReadable: ['plugins/./cache'] }), [])
  assert.ok(staticErrors({ outerRepos: ['rel'] }).length > 0)
  const home = tmpHome()
  writeUser(home, { outerRepos: ['~/.local/share'] })
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), /outerRepos/)
})

test('elements of env, claudeEnv, allowedDomains, denyRead and claudeJsonKeys must be strings', () => {
  assert.deepEqual(staticErrors({ env: ['HOME', null, 1], claudeEnv: [true] }), [
    'env: null must be a string',
    'env: 1 must be a string',
    'claudeEnv: true must be a string',
  ])
  assert.deepEqual(staticErrors({ allowedDomains: [['a']], denyRead: [{}], claudeJsonKeys: [false] }), [
    'allowedDomains: ["a"] must be a string',
    'denyRead: {} must be a string',
    'claudeJsonKeys: false must be a string',
  ])
  // A non-string element is not also reported as a name that changes bash.
  assert.deepEqual(staticErrors({ env: [{}, 'BASH_ENV'] }), [
    'env: {} must be a string',
    'env cannot have BASH_ENV: they change how bash runs outside the sandbox',
  ])
  assert.deepEqual(staticErrors({ env: 'HOME' }), ['env must be an array of strings'])
  assert.deepEqual(staticErrors({}), [])
})

test('elements of env, claudeEnv, allowedDomains, denyRead and claudeJsonKeys must not be empty', () => {
  for (const key of ['env', 'claudeEnv', 'allowedDomains', 'denyRead', 'claudeJsonKeys']) {
    assert.deepEqual(staticErrors({ [key]: [''] }), [`${key}: "" must be a non-empty string`], key)
  }
  // One line per empty element, in order with the type errors.
  assert.deepEqual(staticErrors({ denyRead: ['', '~/.aws', null, ''] }), [
    'denyRead: "" must be a non-empty string',
    'denyRead: null must be a string',
    'denyRead: "" must be a non-empty string',
  ])
  // An empty name is not also reported as a name that changes bash.
  assert.deepEqual(staticErrors({ env: ['', 'BASH_ENV'] }), [
    'env: "" must be a non-empty string',
    'env cannot have BASH_ENV: they change how bash runs outside the sandbox',
  ])
  // Only the empty string: a string of spaces is not checked here.
  assert.deepEqual(staticErrors({ denyRead: [' '], allowedDomains: [' '] }), [])
})

test('an empty element in the user config fails with a config error', () => {
  const home = tmpHome()
  writeUser(home, { denyRead: [''] })
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), /invalid config:[\s\S]*denyRead: "" must be a non-empty string/)
})

test('non-string elements in the user config fail with a config error', () => {
  for (const [user, want] of [
    [{ env: [null] }, /env: null must be a string/],
    [{ env: null }, /env: null must be a string/],
    [{ claudeEnv: [['B']] }, /claudeEnv: \["B"\] must be a string/],
    [{ denyRead: { a: 1 } }, /denyRead: \{"a":1\} must be a string/],
  ]) {
    const home = tmpHome()
    writeUser(home, user)
    assert.throws(() => loadConfig({ srcDir, home, env: {} }), want, JSON.stringify(user))
  }
  const home = tmpHome()
  writeUser(home, { env: 'FOO' })
  assert.ok(loadConfig({ srcDir, home, env: {} }).config.env.includes('FOO'))
})

test('string array keys missing from the defaults load as empty arrays', () => {
  const src = tmpHome()
  fs.writeFileSync(path.join(src, 'config.json'), '{}')
  const { config } = loadConfig({ srcDir: src, home: tmpHome(), env: {} })
  for (const key of ['allowedDomains', 'denyRead', 'claudeJsonKeys', 'env', 'claudeEnv']) assert.deepEqual(config[key], [], key)
  fs.writeFileSync(path.join(src, 'config.json'), '{"env": "HOME"}')
  assert.throws(() => loadConfig({ srcDir: src, home: tmpHome(), env: {} }), /env must be an array of strings/)
})

test('mcpOAuth elements are checked', () => {
  assert.deepEqual(staticErrors({ mcpOAuth: [{ url: 'https://a.example/mcp/x' }, { url: 'https://a.example/mcp/y' }] }), [])
  const errs = (m) => staticErrors({ mcpOAuth: m }).join('\n')
  assert.match(errs([{ url: 'http://a.example/mcp' }]), /only https on port 443 can be an mcpOAuth target/)
  assert.match(errs([{ url: 'https://a.example:8443/mcp' }]), /port 443/)
  assert.match(errs([{ url: 'https://api.github.com/x' }]), /GitHub hosts/)
  assert.match(errs([{ url: 'https://a.example/mcp', headers: {} }]), /unknown key headers/)
  assert.match(errs([{}]), /url must be a string/)
  assert.match(errs(['https://a.example']), /must be an object/)
  assert.match(errs({ url: 'https://a.example' }), /must be an array/)
  assert.match(errs([{ url: 'https://a.example/mcp' }, { url: 'https://a.example/mcp/x' }]), /mcpOAuth\[1\].*overlaps mcpOAuth\[0\]/)
  assert.match(errs([{ url: 'https://a.example/' }, { url: 'https://a.example/mcp/x' }]), /overlaps/)
})

test('targets overlap when one path is under the other on the same host', () => {
  assert.equal(targetsOverlap({ host: 'a', basePath: '/mcp' }, { host: 'a', basePath: '/mcp/x' }), true)
  assert.equal(targetsOverlap({ host: 'a', basePath: '/' }, { host: 'a', basePath: '/x' }), true)
  assert.equal(targetsOverlap({ host: 'a', basePath: '/mcp' }, { host: 'a', basePath: '/mcpx' }), false)
  assert.equal(targetsOverlap({ host: 'a', basePath: '/mcp' }, { host: 'b', basePath: '/mcp' }), false)
})

test('mcpOAuth is appended, and its store is in the default denyRead', () => {
  const home = tmpHome()
  writeUser(home, { mcpOAuth: [{ url: 'https://a.example/mcp' }] })
  const { config } = loadConfig({ srcDir, home, env: {} })
  assert.deepEqual(config.mcpOAuth, [{ url: 'https://a.example/mcp' }])
  assert.ok(config.denyRead.includes('~/.local/state/local-sandbox/mcp-oauth'))
})

test('an install directory in a place the sandbox writes fails', () => {
  const home = tmpHome()
  const install = path.join(home, '.local/share/local-sandbox/cache/x')
  fs.mkdirSync(install, { recursive: true })
  fs.copyFileSync(path.join(srcDir, 'config.json'), path.join(install, 'config.json'))
  assert.throws(() => loadConfig({ srcDir: install, home, env: {} }), /is installed in .*overlaps/)
  // Through a symlink too.
  const link = path.join(home, 'link')
  fs.symlinkSync(install, link)
  assert.throws(() => loadConfig({ srcDir: link, home, env: {} }), /is installed in .*overlaps/)
})

test('an install directory in or containing ~/.claude/debug or ~/.npm/_logs fails', () => {
  for (const rel of ['.npm/_logs/x', '.npm', '.claude']) {
    const home = tmpHome()
    const install = path.join(home, rel)
    fs.mkdirSync(install, { recursive: true })
    fs.copyFileSync(path.join(srcDir, 'config.json'), path.join(install, 'config.json'))
    assert.throws(() => loadConfig({ srcDir: install, home, env: {} }), /is installed in .*overlaps/, rel)
  }
})

test('extraWrite and the install directory cannot overlap in either direction', () => {
  const home = tmpHome()
  const install = path.join(home, 'tools/local-sandbox/v1')
  fs.mkdirSync(path.join(install, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(home, 'tools/local-sandbox/v10'))
  fs.copyFileSync(path.join(srcDir, 'config.json'), path.join(install, 'config.json'))
  for (const dir of ['~/tools', '~/tools/local-sandbox/v1', '~/tools/local-sandbox/v1/lib']) {
    writeUser(home, { extraWrite: [{ dir, files: ['*.md'] }] })
    assert.throws(() => loadConfig({ srcDir: install, home, env: {} }), /is installed in .*overlaps/, dir)
  }
  writeUser(home, { extraWrite: [{ dir: '~/tools/local-sandbox/v10', files: ['*.md'] }] })
  assert.doesNotThrow(() => loadConfig({ srcDir: install, home, env: {} }))
})

test('the OAuth callback port is opened only when a writeAllow entry has keepAuthorization', () => {
  const keep = { host: 'mcp.example.com', path: '/', keepAuthorization: true }
  const loaded = (user) => {
    const home = tmpHome()
    writeUser(home, user)
    return oauthCallbackPort(loadConfig({ srcDir, home, env: {} }).config)
  }
  assert.equal(loaded({}), null)
  assert.equal(loaded({ mcpOAuth: [{ url: 'https://a.example/mcp' }] }), null)
  assert.equal(loaded({ writeAllow: [keep] }), 47391)
  assert.equal(loaded({ writeAllow: [keep], mcpOAuthCallbackPort: 50000 }), 50000)
  assert.equal(loaded({ writeAllow: [keep], mcpOAuthCallbackPort: null }), null)
  assert.equal(loaded({ writeAllow: [{ host: 'mcp.example.com', path: '/' }], mcpOAuthCallbackPort: 50000 }), null)
  // The same truthiness as the proxy's check of keepAuthorization.
  for (const v of [false, 0, '', null]) {
    assert.equal(oauthCallbackPort({ mcpOAuthCallbackPort: 47391, writeAllow: [{ host: 'a', path: '/', keepAuthorization: v }] }), null, String(v))
  }
  assert.equal(oauthCallbackPort({ mcpOAuthCallbackPort: 47391, writeAllow: [{ host: 'a', path: '/' }, keep] }), 47391)
  assert.equal(oauthCallbackPort({ mcpOAuthCallbackPort: 47391 }), null)
})

// ---------- extraWrite history ----------

// historyErrors for one extraWrite entry, with ~/notes and files * recorded.
function historyCheck(home, entry, history = { version: 1, extraWrite: [{ dir: path.join(home, 'notes'), files: ['*'] }] }) {
  writeUser(home, { extraWrite: [entry] })
  const { config } = loadConfig({ srcDir, home, env: {} })
  return historyErrors(config, history, home)
}

test('a dir through a symlink planted under an earlier entry fails', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, 'outside'))
  fs.symlinkSync(path.join(home, 'outside'), path.join(home, 'notes/sub'))
  const errors = historyCheck(home, { dir: '~/notes/sub', files: ['*.md'] })
  assert.equal(errors.length, 1)
  assert.match(errors[0], new RegExp(`^extraWrite: dir ~/notes/sub goes through ${home}/notes/sub, a symlink where the sandbox could write before \\(extraWrite dir ${home}/notes, files \\*\\); remove it`))
})

// A looping one fails earlier, as too many symlinks.
test('a dangling symlink under an earlier entry fails', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.symlinkSync('missing', path.join(home, 'notes/sub'))
  const errors = historyCheck(home, { dir: '~/notes/sub', files: ['*.md'] })
  assert.match(errors[0] ?? '', /a symlink where the sandbox could write before/)
})

test('a real directory under an earlier entry loads', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes/sub'), { recursive: true })
  assert.deepEqual(historyCheck(home, { dir: '~/notes/sub', files: ['*.md'] }), [])
  assert.deepEqual(historyCheck(home, { dir: '~/notes/x', files: ['*.md'] }), [])
  // ~/ dirs are joined as text: ~/notes/sub/../x is ~/notes/x.
  assert.deepEqual(historyCheck(home, { dir: '~/notes/sub/../x', files: ['*.md'] }), [])
})

test('every covered place on the way is checked, not only the first', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes/sub'), { recursive: true })
  fs.mkdirSync(path.join(home, 'outside'))
  fs.symlinkSync(path.join(home, 'outside'), path.join(home, 'notes/sub/deep'))
  const errors = historyCheck(home, { dir: '~/notes/sub/deep', files: ['*.md'] })
  assert.match(errors[0] ?? '', new RegExp(`goes through ${home}/notes/sub/deep, a symlink`))
})

test('a symlink outside reaching a planted symlink fails', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, 'outside'))
  fs.symlinkSync(path.join(home, 'outside'), path.join(home, 'notes/sub'))
  fs.symlinkSync(path.join(home, 'notes/sub'), path.join(home, 'other'))
  const errors = historyCheck(home, { dir: '~/other', files: ['*.md'] })
  assert.match(errors[0] ?? '', new RegExp(`dir ~/other goes through ${home}/notes/sub, a symlink`))
})

test('the real path of a symlink the user made loads', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, 'Dropbox/notes'), { recursive: true })
  fs.symlinkSync(path.join(home, 'Dropbox/notes'), path.join(home, 'notes/sub'))
  assert.deepEqual(historyCheck(home, { dir: '~/Dropbox/notes', files: ['*.md'] }), [])
})

test('patterns with several segments cover only the places they match', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, 'elsewhere'))
  fs.symlinkSync(path.join(home, 'elsewhere'), path.join(home, 'notes/tasks'))
  const history = { version: 1, extraWrite: [{ dir: path.join(home, 'notes'), files: ['*/*.md'] }] }
  assert.deepEqual(historyCheck(home, { dir: '~/notes/tasks', files: ['*.md'] }, history), [])
  // A match of the whole pattern is covered.
  fs.unlinkSync(path.join(home, 'notes/tasks'))
  fs.mkdirSync(path.join(home, 'notes/tasks'))
  fs.symlinkSync(path.join(home, 'elsewhere'), path.join(home, 'notes/tasks/x.md'))
  assert.match(historyCheck(home, { dir: '~/notes/tasks/x.md', files: ['*.txt'] }, history)[0] ?? '', /notes\/tasks\/x\.md, a symlink where .*files \*\/\*\.md/)
})

test('letter case is not told apart when matching earlier entries', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, 'outside'))
  fs.symlinkSync(path.join(home, 'outside'), path.join(home, 'notes/sub'))
  const history = { version: 1, extraWrite: [{ dir: path.join(home, 'Notes'), files: ['SUB'] }] }
  assert.match(historyCheck(home, { dir: '~/notes/sub', files: ['*.md'] }, history)[0] ?? '', /a symlink where/)
})

test('.. going back out of a covered place fails', () => {
  for (const dir of ['notes/sub/../x', 'notes/sub/..', 'notes/sub/m/../../x']) {
    const home = tmpHome()
    fs.mkdirSync(path.join(home, 'notes/sub'), { recursive: true })
    fs.mkdirSync(path.join(home, 'notes/x'))
    const errors = historyCheck(home, { dir: `${home}/${dir}`, files: ['*.md'] })
    assert.match(errors[0] ?? '', /was resolved to .*, not under .*notes\/sub, where the sandbox could write before/, dir)
  }
  // .. in the target of a symlink outside.
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes/sub'), { recursive: true })
  fs.mkdirSync(path.join(home, 'notes/x'))
  fs.symlinkSync('notes/sub/../x', path.join(home, 'link'))
  assert.match(historyCheck(home, { dir: '~/link', files: ['*.md'] })[0] ?? '', /not under .*notes\/sub,/)
})

test('a covered place replaced between resolving the dir and the check fails', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, 'outside'))
  fs.symlinkSync(path.join(home, 'outside'), path.join(home, 'notes/sub'))
  writeUser(home, { extraWrite: [{ dir: '~/notes/sub', files: ['*.md'] }] })
  const { config } = loadConfig({ srcDir, home, env: {} })
  assert.equal(config.extraWrite[0].realDir, path.join(home, 'outside'))
  fs.unlinkSync(path.join(home, 'notes/sub'))
  fs.mkdirSync(path.join(home, 'notes/sub'))
  const errors = historyErrors(config, { version: 1, extraWrite: [{ dir: path.join(home, 'notes'), files: ['*'] }] }, home)
  assert.match(errors[0] ?? '', new RegExp(`dir ~/notes/sub was resolved to ${home}/outside, not under ${home}/notes/sub,`))
})

test('a dangling symlink before a covered place fails', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes/sub'), { recursive: true })
  fs.symlinkSync(path.join(home, 'notes/sub/missing'), path.join(home, 'link'))
  assert.match(historyCheck(home, { dir: '~/link', files: ['*.md'] })[0] ?? '', /not under .*notes\/sub,/)
})

test('one error per dir, for every dir', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, 'outside'))
  fs.symlinkSync(path.join(home, 'outside'), path.join(home, 'notes/a'))
  fs.symlinkSync(path.join(home, 'outside'), path.join(home, 'notes/b'))
  writeUser(home, { extraWrite: [{ dir: '~/notes/a', files: ['x.md'] }, { dir: '~/notes/b', files: ['y.md'] }] })
  const { config } = loadConfig({ srcDir, home, env: {} })
  const errors = historyErrors(config, { version: 1, extraWrite: [{ dir: path.join(home, 'notes'), files: ['*', 'a'] }] }, home)
  assert.equal(errors.length, 2)
})

test('an empty history finds nothing', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, 'outside'))
  fs.symlinkSync(path.join(home, 'outside'), path.join(home, 'notes/sub'))
  assert.deepEqual(historyCheck(home, { dir: '~/notes/sub', files: ['*.md'] }, EMPTY_HISTORY), [])
})

test('parseHistory accepts the recorded form and refuses others', () => {
  const ok = { version: 1, extraWrite: [{ dir: '/Users/me/notes', files: ['*', '*/*.md'] }] }
  assert.deepEqual(parseHistory(JSON.stringify(ok)), ok)
  for (const [text, re] of [
    ['{', /not JSON/],
    ['[]', /not a JSON object/],
    ['{"version":2,"extraWrite":[]}', /version is not 1/],
    ['{"version":1}', /extraWrite is not an array/],
    ['{"version":1,"extraWrite":[1]}', /extraWrite\[0\] is not an object/],
    ['{"version":1,"extraWrite":[{"dir":"rel","files":[]}]}', /extraWrite\[0\]\.dir/],
    ['{"version":1,"extraWrite":[{"dir":"/a/../b","files":[]}]}', /extraWrite\[0\]\.dir/],
    ['{"version":1,"extraWrite":[{"dir":"/a/.x","files":[]}]}', /extraWrite\[0\]\.dir/],
    ['{"version":1,"extraWrite":[{"dir":"/a"}]}', /extraWrite\[0\]\.files is not an array/],
    ['{"version":1,"extraWrite":[{"dir":"/a","files":["["]}]}', /files: "\[" cannot have/],
    ['{"version":1,"extraWrite":[{"dir":"/a","files":["**"]}]}', /files: "\*\*" cannot have \*\*/],
    ['{"version":1,"extraWrite":[{"dir":"/a","files":[1]}]}', /files: 1 must be/],
  ]) {
    assert.throws(() => parseHistory(text), re, text)
  }
})

test('mergeHistory adds the real dirs and merges files of the same dir', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'real/notes'), { recursive: true })
  fs.symlinkSync(path.join(home, 'real/notes'), path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, 'docs'))
  writeUser(home, { extraWrite: [{ dir: '~/notes', files: ['*.md', 'x/*.txt'] }, { dir: '~/docs', files: ['*.md'] }] })
  const { config } = loadConfig({ srcDir, home, env: {} })
  const before = { version: 1, extraWrite: [{ dir: path.join(home, 'real/notes'), files: ['*'] }, { dir: '/old', files: ['a'] }] }
  assert.deepEqual(mergeHistory(before, config), {
    version: 1,
    extraWrite: [
      { dir: path.join(home, 'real/notes'), files: ['*', '*.md', 'x/*.txt'] },
      { dir: '/old', files: ['a'] },
      { dir: path.join(home, 'docs'), files: ['*.md'] },
    ],
  })
  // The input is not changed, and merging again changes nothing.
  assert.deepEqual(before.extraWrite[0].files, ['*'])
  const once = mergeHistory(before, config)
  assert.deepEqual(mergeHistory(once, config), once)
  assert.deepEqual(mergeHistory(EMPTY_HISTORY, { extraWrite: [] }), { version: 1, extraWrite: [] })
})

// ---------- the history in the other checks ----------

function writeHistory(home, extraWrite) {
  const p = historyPath(home)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify({ version: 1, extraWrite }))
  return p
}

test('writablePlace finds places an entry of the history let the sandbox write', () => {
  const home = tmpHome()
  const notes = path.join(home, 'notes')
  fs.mkdirSync(path.join(notes, 'bin'), { recursive: true })
  fs.mkdirSync(path.join(notes, 'a'), { recursive: true })
  fs.mkdirSync(path.join(home, 'other'))
  fs.writeFileSync(path.join(notes, 'bin/claude'), '')
  fs.symlinkSync(path.join(home, 'other'), path.join(notes, 'link'))
  const places = (files) => writablePlaces({}, home, { version: 1, extraWrite: [{ dir: notes, files }] })
  // A regular file and a symlink pointing outside, both below a match.
  assert.deepEqual(writablePlace(path.join(notes, 'bin/claude'), places(['*'])), { place: path.join(notes, 'bin'), entry: { dir: notes, file: '*' } })
  assert.equal(writablePlace(path.join(notes, 'link/claude'), places(['*'])).place, path.join(notes, 'link'))
  // Patterns match step by step; letter case is not told apart.
  assert.equal(writablePlace(path.join(notes, 'bin/claude'), places(['*.md'])), undefined)
  assert.equal(writablePlace(path.join(notes, 'BIN/claude'), places(['bin'])).place, path.join(notes, 'BIN'))
  assert.equal(writablePlace(path.join(notes, 'a/x.md/y'), places(['*/*.md'])).place, path.join(notes, 'a/x.md'))
  assert.equal(writablePlace(path.join(notes, 'a/claude'), places(['*/*.md'])), undefined)
  assert.equal(writablePlace(path.join(notes, 'a'), places(['*/*.md'])), undefined)
  // The dir itself is not a place the entry let the sandbox write.
  assert.equal(writablePlace(notes, places(['*'])), undefined)
  // Without the history, as before.
  assert.equal(writablePlace(path.join(notes, 'bin/claude'), writableRoots({}, home)), undefined)
  assert.equal(writablePlace(path.join(notes, 'bin/claude'), withHistory(places(['*']), EMPTY_HISTORY)), undefined)
})

test('a place both roots and the history cover is reported as a root; the first step wins', () => {
  const home = tmpHome()
  const notes = path.join(home, 'notes')
  fs.mkdirSync(path.join(notes, 'sub'), { recursive: true })
  const history = { version: 1, extraWrite: [{ dir: notes, files: ['*'] }] }
  const p = path.join(notes, 'sub/deeper/claude')
  const err = (realDir) => writablePlaceError(p, writablePlaces({ extraWrite: [{ realDir }] }, home, history))
  // The same step: the root.
  assert.equal(err(path.join(notes, 'sub')), `${p} goes through ${notes}/sub, which the sandbox can write`)
  // The history at an earlier step than the root.
  assert.match(err(path.join(notes, 'sub/deeper')), /goes through .*\/notes\/sub, where the sandbox could write before/)
  // The root at an earlier step than the history.
  assert.equal(err(notes), `${p} goes through ${notes}, which the sandbox can write`)
})

test('claudePath, caCerts and the user config through a place of the history fail', () => {
  const home = tmpHome()
  const notes = path.join(home, 'notes')
  fs.mkdirSync(path.join(notes, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(notes, 'bin/claude'), '')
  fs.writeFileSync(path.join(notes, 'bin/ca.pem'), '')
  writeUser(home, { claudePath: '~/notes/bin/claude', caCerts: [{ path: '~/notes/bin/ca.pem' }] })
  assert.doesNotThrow(() => loadConfig({ srcDir, home, env: {} }))
  const file = writeHistory(home, [{ dir: notes, files: ['*'] }])
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), (e) =>
    e.message.includes(`claudePath: ${notes}/bin/claude goes through ${notes}/bin, where the sandbox could write before (extraWrite dir ${notes}, files *); move it out of there, or if you have checked what is there, remove ${file} to forget the earlier entries`) &&
    e.message.includes(`caCerts[0]: ${notes}/bin/ca.pem goes through ${notes}/bin, where the sandbox could write before`))
  writeHistory(home, [{ dir: notes, files: ['*.md'] }])
  assert.doesNotThrow(() => loadConfig({ srcDir, home, env: {} }))
  // The user config itself.
  writeHistory(home, [{ dir: notes, files: ['*'] }])
  writeUser(home, {})
  assert.throws(() => loadConfig({ srcDir, home, env: { XDG_CONFIG_HOME: path.join(notes, 'cfg') } }), /local-sandbox\/config.json goes through .*\/notes\/cfg, where the sandbox could write before/)
})

test('loadConfig returns the history, and fails when it cannot be used', () => {
  const home = tmpHome()
  assert.deepEqual(loadConfig({ srcDir, home, env: {} }).history, EMPTY_HISTORY)
  writeHistory(home, [{ dir: path.join(home, 'notes'), files: ['*'] }])
  assert.deepEqual(loadConfig({ srcDir, home, env: {} }).history.extraWrite, [{ dir: path.join(home, 'notes'), files: ['*'] }])
  fs.writeFileSync(historyPath(home), '{')
  assert.throws(() => loadConfig({ srcDir, home, env: {} }), /cannot use .*extra-write-history.json: not JSON .*; fix or remove it/)
})

test('the install directory cannot overlap a place of the history in any direction', () => {
  const home = tmpHome()
  const file = historyPath(home)
  const notes = path.join(home, 'notes')
  const install = path.join(notes, 'ls')
  const errs = (dir, files) => installHistoryErrors(install, { version: 1, extraWrite: [{ dir, files }] }, file)
  // The install directory is a place the entry let the sandbox write.
  assert.deepEqual(errs(notes, ['*']), [`local-sandbox is installed in ${install}, which overlaps ${install}, where the sandbox could write before (extraWrite dir ${notes}, files *); install it elsewhere, or if you have checked what is there, remove ${file} to forget the earlier entries`])
  assert.match(errs(home, ['*'])[0], new RegExp(`which overlaps ${home}/notes, where`))
  // The entry's dir is the install directory or below it.
  assert.match(errs(install, ['*.md'])[0], new RegExp(`which overlaps ${install}, where`))
  assert.match(errs(path.join(install, 'lib'), ['*.md'])[0], new RegExp(`which overlaps ${install}/lib, where`))
  // The install directory contains a place the entry let the sandbox write.
  assert.deepEqual(errs(notes, ['*/*']), [`local-sandbox is installed in ${install}, which overlaps ${notes}, where the sandbox could write before (extraWrite dir ${notes}, files */*); install it elsewhere, or if you have checked what is there, remove ${file} to forget the earlier entries`])
  assert.equal(errs(home, ['notes/*/x']).length, 1)
  // No overlap.
  assert.deepEqual(errs(notes, ['*.md']), [])
  assert.deepEqual(errs(notes, ['x/*']), [])
  assert.deepEqual(errs(path.join(home, 'other'), ['*']), [])
  assert.deepEqual(errs(install, []), [])
})

test('an install directory under a place of the history fails to load', () => {
  const home = tmpHome()
  const install = path.join(home, 'notes/ls')
  fs.mkdirSync(install, { recursive: true })
  fs.copyFileSync(path.join(srcDir, 'config.json'), path.join(install, 'config.json'))
  assert.doesNotThrow(() => loadConfig({ srcDir: install, home, env: {} }))
  writeHistory(home, [{ dir: path.join(home, 'notes'), files: ['*'] }])
  assert.throws(() => loadConfig({ srcDir: install, home, env: {} }), /is installed in .*, which overlaps .*, where the sandbox could write before/)
})

// ---------- names made in the sandbox in the messages ----------

// A name with LF must not start a line of its own in a message (a forged
// "sandbox: ..." line): LF in such a path is shown as \x0A.
const FORGED = 'x\nsandbox: error: fake'
const SHOWN = 'x\\x0Asandbox: error: fake'

function configError(home, opts = {}) {
  try {
    loadConfig({ srcDir, home, env: {}, ...opts })
  } catch (e) {
    return e.message
  }
  assert.fail('loadConfig did not fail')
}

test('scanExtraWrite shows LF in the names it reports as \\x0A', () => {
  const home = tmpHome()
  const dir = path.join(home, 'tasks')
  fs.mkdirSync(path.join(dir, `w*${FORGED}`), { recursive: true })
  fs.mkdirSync(path.join(dir, `d${FORGED}`), { recursive: true })
  fs.symlinkSync('/etc', path.join(dir, `l${FORGED}`))
  const warnings = []
  const problems = scanExtraWrite(resolveExtraWrite({ extraWrite: [{ dir, files: ['*'] }] }, home), (m) => warnings.push(m))
  assert.deepEqual(warnings, [`removing a symlink in ${dir}: ${dir}/l${SHOWN}`])
  assert.deepEqual(problems.sort(), [`${dir}/d${SHOWN} is a directory matching *`, `${dir}/w*${SHOWN} has *, ?, [ or ] in its name`])
})

test('the resolved dir of extraWrite and outerRepos in config errors shows LF as \\x0A', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, `q[${FORGED}`))
  fs.symlinkSync(path.join(home, `q[${FORGED}`), path.join(home, 'l'))
  const repos = path.join(home, '.local/share/local-sandbox/repos')
  fs.mkdirSync(path.join(repos, FORGED), { recursive: true })
  fs.symlinkSync(path.join(repos, FORGED), path.join(home, 'r'))
  writeUser(home, { extraWrite: [{ dir: '~/l', files: ['*'] }], outerRepos: ['~/r'] })
  const msg = configError(home)
  assert.ok(msg.includes(`extraWrite: dir ~/l (${home}/q[${SHOWN}) cannot have *, ?, [ or ]`), msg)
  assert.ok(msg.includes(`outerRepos: ~/r (${repos}/${SHOWN}) is in`), msg)
  assert.ok(!msg.includes(FORGED), msg)
})

test('the place an extraWrite dir goes through shows LF as \\x0A', () => {
  // ~/old/l, left by a sandbox of an earlier start, points into the current
  // extraWrite dir ~/cur, which the walk reports as the first writable place.
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'old'))
  fs.mkdirSync(path.join(home, 'cur', FORGED), { recursive: true })
  fs.symlinkSync(path.join(home, 'cur', FORGED), path.join(home, 'old/l'))
  writeUser(home, { extraWrite: [{ dir: '~/cur', files: ['*'] }, { dir: '~/old/l', files: ['*.md'] }] })
  const msg = configError(home)
  assert.ok(msg.includes(`extraWrite: dir ~/old/l goes through ${home}/cur/${SHOWN}, which the sandbox can write`), msg)
  assert.ok(!msg.includes(FORGED), msg)
})

test('the extraWrite dir overlapping the install shows LF as \\x0A', () => {
  const home = tmpHome()
  const src = path.join(home, 'src')
  fs.mkdirSync(path.join(src, FORGED), { recursive: true })
  fs.copyFileSync(path.join(srcDir, 'config.json'), path.join(src, 'config.json'))
  fs.symlinkSync(path.join(src, FORGED), path.join(home, 'l'))
  writeUser(home, { extraWrite: [{ dir: '~/l', files: ['*.md'] }] })
  const msg = configError(home, { srcDir: src })
  assert.ok(msg.includes(`local-sandbox is installed in ${src}, which overlaps ${src}/${SHOWN}, a place the sandbox can write`), msg)
  assert.ok(!msg.includes(FORGED), msg)
})

test('historyErrors shows LF in the resolved dir as \\x0A', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'notes'))
  fs.mkdirSync(path.join(home, FORGED))
  fs.symlinkSync(path.join(home, FORGED), path.join(home, 'notes/sub'))
  writeUser(home, { extraWrite: [{ dir: '~/notes/sub', files: ['*.md'] }] })
  const { config } = loadConfig({ srcDir, home, env: {} })
  fs.unlinkSync(path.join(home, 'notes/sub'))
  fs.mkdirSync(path.join(home, 'notes/sub'))
  const errors = historyErrors(config, { version: 1, extraWrite: [{ dir: path.join(home, 'notes'), files: ['*'] }] }, home)
  assert.ok((errors[0] ?? '').includes(`was resolved to ${home}/${SHOWN}, not under`), errors[0])
})

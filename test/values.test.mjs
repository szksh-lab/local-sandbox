import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { rootCertificates } from 'node:tls'
import { test } from 'node:test'
import { historyPath, staticErrors, writablePlaces } from '../lib/config.mjs'
import {
  CommandValue,
  GPG_PROGRAM_REGEXP,
  SIGNING_CONFIG_REGEXP,
  certificateBlocks,
  collectCaCerts,
  configFileError,
  execFailure,
  filteredPath,
  filteredPathInfo,
  gpgProgramFrom,
  linkChainError,
  headerLines,
  onceLog,
  parseValue,
  resolveCommand,
  runCommand,
  runFile,
  signReply,
  signingConfigFrom,
  startConfigFiles,
  valueSpecErrors,
} from '../lib/values.mjs'
import { makeTmpdir } from './tmpdir.mjs'

function tmp() {
  return fs.realpathSync(makeTmpdir('sbx-values-'))
}

function exe(p, body = '#!/bin/sh\necho ok\n') {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, body, { mode: 0o755 })
  return p
}

test('PATH drops relative entries and places the sandbox writes', () => {
  const w = tmp()
  assert.equal(filteredPath(`/usr/bin:rel::${w}/bin:/bin`, [w]), '/usr/bin:/bin')
})

test('commands are found in PATH outside the places the sandbox writes', () => {
  const d = tmp()
  const writable = path.join(d, 'w')
  exe(path.join(writable, 'bin/tool'))
  exe(path.join(d, 'safe/tool'))
  const p = resolveCommand('tool', { pathEnv: `${writable}/bin:${d}/safe`, roots: [writable], home: d })
  assert.equal(p, path.join(d, 'safe/tool'))
  assert.throws(() => resolveCommand('tool', { pathEnv: `${writable}/bin`, roots: [writable], home: d }), /not found/)
  assert.throws(() => resolveCommand('a/tool', { pathEnv: '', roots: [], home: d }), /relative path/)
})

test('every symlink hop must be outside the places the sandbox writes', () => {
  const d = tmp()
  const writable = path.join(d, 'w')
  exe(path.join(writable, 'real'))
  fs.mkdirSync(path.join(d, 'bin'))
  // A link outside pointing into the writable place.
  fs.symlinkSync(path.join(writable, 'real'), path.join(d, 'bin/tool'))
  assert.throws(() => resolveCommand('tool', { pathEnv: `${d}/bin`, roots: [writable], home: d }), /sandbox can write/)
  // A link outside pointing to a link inside the writable place.
  exe(path.join(d, 'safe/real'))
  fs.symlinkSync(path.join(d, 'safe/real'), path.join(writable, 'hop'))
  fs.symlinkSync(path.join(writable, 'hop'), path.join(d, 'bin/tool2'))
  assert.throws(() => resolveCommand('tool2', { pathEnv: `${d}/bin`, roots: [writable], home: d }), /sandbox can write/)
  // A link chain fully outside is returned as the link, not its target (in a
  // directory of its own: bin is skipped as a whole for tool and tool2).
  fs.mkdirSync(path.join(d, 'bin3'))
  fs.symlinkSync(path.join(d, 'safe/real'), path.join(d, 'bin3/tool3'))
  assert.equal(resolveCommand('tool3', { pathEnv: `${d}/bin:${d}/bin3`, roots: [writable], home: d }), path.join(d, 'bin3/tool3'))
})

// A symlink in a place the sandbox writes can be pointed elsewhere after the
// check, so a way through it is refused even when it points outside now.
test('a way through a symlink in a place the sandbox writes is refused', async () => {
  const d = tmp()
  const w = path.join(d, 'w')
  exe(path.join(d, 'safe/tool'))
  fs.writeFileSync(path.join(d, 'safe/cfg'), '')
  fs.writeFileSync(path.join(d, 'safe/ca.pem'), '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n')
  fs.mkdirSync(w)
  fs.symlinkSync(path.join(d, 'safe'), path.join(w, 'a'))
  const roots = [w]
  assert.equal(linkChainError(path.join(d, 'safe/tool'), roots), undefined)
  assert.equal(linkChainError(path.join(w, 'a/tool'), roots), `${w}/a/tool goes through ${w}, which the sandbox can write`)
  assert.throws(() => resolveCommand(path.join(w, 'a/tool'), { pathEnv: '', roots, home: d }), /goes through .*, which the sandbox can write/)
  assert.throws(() => resolveCommand('tool', { pathEnv: `${w}/a`, roots, home: d }), /not found/)
  assert.equal(filteredPath(`${w}/a:${d}/safe`, roots), `${d}/safe`)
  assert.match(configFileError(path.join(w, 'a/cfg'), roots), /goes through .*, which the sandbox can write/)
  assert.match(configFileError(path.join(w, 'a/missing'), roots), /goes through .*, which the sandbox can write/)
  // A link outside that goes through the link inside.
  fs.mkdirSync(path.join(d, 'bin'))
  fs.symlinkSync(path.join(w, 'a/tool'), path.join(d, 'bin/tool'))
  assert.throws(() => resolveCommand('tool', { pathEnv: `${d}/bin`, roots, home: d }), /goes through .*, which the sandbox can write/)
  // caCerts are skipped when read.
  const logs = []
  const blocks = await collectCaCerts({ caCerts: [{ path: path.join(w, 'a/ca.pem') }, { path: path.join(d, 'safe/ca.pem') }] }, { roots, home: d, log: (m) => logs.push(m) })
  assert.equal(blocks.length, 1)
  assert.deepEqual(logs, [`caCerts[0]: ${w}/a/ca.pem goes through ${w}, which the sandbox can write`])
})

test('the way to a file takes ".." as the OS does', () => {
  const d = tmp()
  const s = path.join(d, 's')
  const w = path.join(d, 'w')
  fs.mkdirSync(path.join(s, 'x'), { recursive: true })
  fs.mkdirSync(path.join(w, 'd'), { recursive: true })
  exe(path.join(s, 'x/f'))
  exe(path.join(w, 'f'))
  // s/gpg -> x/link/../f, where x/link is a directory in w: the OS opens w/f.
  fs.symlinkSync('../../w/d', path.join(s, 'x/link'))
  fs.symlinkSync('x/link/../f', path.join(s, 'gpg'))
  assert.equal(fs.realpathSync(path.join(s, 'gpg')), path.join(w, 'f'))
  assert.equal(linkChainError(path.join(s, 'gpg'), [w]), `${s}/gpg goes through ${w}, which the sandbox can write`)
  // ".." in the path itself, after a symlinked directory.
  assert.match(linkChainError(`${s}/x/link/../f`, [w]), /goes through .*, which the sandbox can write/)
  // Not writable: the file the OS opens is checked, whether or not s/x/f exists.
  fs.rmSync(path.join(s, 'x/f'))
  assert.equal(linkChainError(path.join(s, 'gpg'), [path.join(d, 'other')]), undefined)
})

test('letter case and normalization are not told apart', () => {
  const d = tmp()
  const w = path.join(d, 'w')
  exe(path.join(w, 'tool'))
  // On a case-insensitive file system W is w; elsewhere it is refused anyway.
  assert.match(linkChainError(path.join(d, 'W/tool'), [w]), /which the sandbox can write/)
  assert.equal(filteredPath(`${d}/W`, [w]), '')
  assert.match(linkChainError(path.join(d, 'cafe\u0301/x'), [path.join(d, 'caf\u00e9')]), /which the sandbox can write/)
})

test('too many symlinks, a missing file, and a directory are refused', () => {
  const d = tmp()
  fs.symlinkSync('loop2', path.join(d, 'loop1'))
  fs.symlinkSync('loop1', path.join(d, 'loop2'))
  assert.equal(linkChainError(path.join(d, 'loop1'), []), `${d}/loop1 has too many symlinks`)
  assert.equal(filteredPath(`${d}/loop1:/usr/bin`, []), '/usr/bin')
  assert.equal(linkChainError(path.join(d, 'missing'), []), `${d}/missing does not exist`)
  assert.equal(linkChainError(path.join(d, 'missing'), [], { missingOk: true }), undefined)
  assert.equal(linkChainError(d, []), `${d} is not a file`)
})

// Commands run outside look names up in the PATH they get: a symlink in a
// PATH directory to a place the sandbox writes would run what the sandbox put
// there, so the whole directory is skipped.
test('PATH directories with a symlink through a place the sandbox writes are skipped', () => {
  const d = tmp()
  const w = path.join(d, 'w')
  fs.mkdirSync(path.join(w, 'dir'), { recursive: true })
  exe(path.join(w, 'helper'))
  exe(path.join(d, 'safe/real'))
  const roots = [w]
  const dirs = {}
  for (const [name, target] of [
    ['file', path.join(w, 'helper')],
    ['dir', path.join(w, 'dir')],
    ['dangling', path.join(w, 'missing')],
    // A link outside through a link inside the writable place.
    ['hop', path.join(w, 'hop')],
  ]) {
    dirs[name] = path.join(d, `bin-${name}`)
    exe(path.join(dirs[name], 'tool'))
    fs.symlinkSync(target, path.join(dirs[name], 'helper'))
  }
  fs.symlinkSync(path.join(d, 'safe/real'), path.join(w, 'hop'))
  // Symlinks to safe places and plain files only: kept.
  const ok = path.join(d, 'bin-ok')
  exe(path.join(ok, 'tool'))
  fs.symlinkSync(path.join(d, 'safe/real'), path.join(ok, 'real'))
  fs.symlinkSync('tool', path.join(ok, 'alias'))
  for (const [name, dir] of Object.entries(dirs)) {
    const logs = []
    const r = filteredPathInfo(`${dir}:${ok}`, roots, (m) => logs.push(m))
    assert.equal(r.path, ok, name)
    assert.equal(r.skipped.length, 1, name)
    assert.equal(r.skipped[0].dir, dir)
    assert.match(r.skipped[0].reason, new RegExp(`^${dir}/helper goes through .*, which the sandbox can write$`), name)
    assert.deepEqual(logs, [`PATH: skipped ${dir}: ${r.skipped[0].reason}`])
  }
  assert.equal(filteredPath(`${dirs.file}:${ok}`, roots), ok)
  // The same directory twice: checked and logged once, skipped both times.
  const logs = []
  assert.equal(filteredPathInfo(`${dirs.file}:${ok}:${dirs.file}`, roots, (m) => logs.push(m)).path, ok)
  assert.equal(logs.length, 1)
  // A directory the sandbox writes, a relative or missing one: skipped without a reason.
  const quiet = filteredPathInfo(`${w}:rel:${d}/missing:${ok}`, roots, (m) => logs.push(m))
  assert.deepEqual(quiet, { path: ok, skipped: [] })
  assert.equal(logs.length, 1)
})

const DATA_VOLUME_MESSAGE = "goes through /System/Volumes/Data, the data volume's other name of /Users, /private and others; write the path (and the symlinks on the way) with those names, or do not use a place that has no other name (such as /home)"

test('PATH directories through the data volume are skipped with a reason, missing or not', () => {
  // By the spelling alone, so this runs where /System/Volumes/Data is missing too.
  const d = tmp()
  const w = path.join(d, 'w')
  const ok = path.join(d, 'ok')
  exe(path.join(ok, 'tool'))
  const alias = `/System/Volumes/Data${d}/missing`
  const bin = path.join(d, 'bin')
  exe(path.join(bin, 'tool'))
  fs.symlinkSync(`/System/Volumes/Data${w}/helper`, path.join(bin, 'helper'))
  const logs = []
  const r = filteredPathInfo(`${alias}:${bin}:${ok}`, [w], (m) => logs.push(m))
  assert.equal(r.path, ok)
  assert.deepEqual(r.skipped, [
    { dir: alias, reason: `${alias} ${DATA_VOLUME_MESSAGE}` },
    { dir: bin, reason: `${bin}/helper ${DATA_VOLUME_MESSAGE}` },
  ])
  assert.deepEqual(logs, r.skipped.map((x) => `PATH: skipped ${x.dir}: ${x.reason}`))
  // A name is looked up after them; the error tells why they were skipped.
  assert.equal(resolveCommand('tool', { pathEnv: `${alias}:${bin}:${ok}`, roots: [w], home: d }), path.join(ok, 'tool'))
  assert.throws(() => resolveCommand('tool', { pathEnv: `${alias}:${bin}`, roots: [w], home: d }), (e) =>
    e.message.includes(`; skipped ${alias}: ${alias} ${DATA_VOLUME_MESSAGE}`) && e.message.includes(`; skipped ${bin}: ${bin}/helper ${DATA_VOLUME_MESSAGE}`))
  // A file through the data volume, by an absolute path.
  assert.equal(linkChainError(`/System/Volumes/Data${ok}/tool`, [w]), `/System/Volumes/Data${ok}/tool ${DATA_VOLUME_MESSAGE}`)
  assert.equal(configFileError(`/System/Volumes/Data${ok}/gitconfig`, [w]), `/System/Volumes/Data${ok}/gitconfig ${DATA_VOLUME_MESSAGE}`)
})

test('PATH directories that exist through the data volume are skipped', { skip: !fs.existsSync(path.join('/System/Volumes/Data', tmp())) && 'no /System/Volumes/Data' }, () => {
  const d = tmp()
  const bin = path.join(d, 'bin')
  exe(path.join(bin, 'tool'))
  const alias = `/System/Volumes/Data${bin}`
  assert.deepEqual(filteredPathInfo(`${alias}:${bin}`, []), { path: bin, skipped: [{ dir: alias, reason: `${alias} ${DATA_VOLUME_MESSAGE}` }] })
  assert.equal(resolveCommand('tool', { pathEnv: `${alias}:${bin}`, roots: [], home: d }), path.join(bin, 'tool'))
})

test('".." in a PATH directory is taken as the OS takes it', () => {
  const d = tmp()
  const w = path.join(d, 'w')
  exe(path.join(w, 'helper'))
  fs.mkdirSync(path.join(d, 'real/sub'), { recursive: true })
  fs.mkdirSync(path.join(d, 'home'))
  // home/x/.. is real, which has the symlink; path.join would make it home.
  fs.symlinkSync(path.join(d, 'real/sub'), path.join(d, 'home/x'))
  fs.symlinkSync(path.join(w, 'helper'), path.join(d, 'real/helper'))
  const dir = `${d}/home/x/..`
  const r = filteredPathInfo(dir, [w])
  assert.equal(r.path, '')
  assert.match(r.skipped[0].reason, /goes through .*, which the sandbox can write/)
})

test('PATH directories that cannot be read are skipped', { skip: process.getuid?.() === 0 }, () => {
  const d = tmp()
  const dir = path.join(d, 'bin')
  exe(path.join(dir, 'tool'))
  const notDir = exe(path.join(d, 'file'))
  try {
    // Searchable but not readable: what is in it cannot be checked.
    for (const mode of [0o311, 0o000]) {
      fs.chmodSync(dir, mode)
      const r = filteredPathInfo(`${dir}:${notDir}`, [])
      assert.equal(r.path, '')
      assert.deepEqual(r.skipped, [
        { dir, reason: 'cannot read it (EACCES)' },
        { dir: notDir, reason: 'cannot read it (ENOTDIR)' },
      ])
    }
  } finally {
    fs.chmodSync(dir, 0o755)
  }
})

test('commands run outside do not find what a skipped PATH directory has', async () => {
  const d = tmp()
  const w = path.join(d, 'w')
  const bin = path.join(d, 'bin')
  exe(path.join(w, 'helper'), '#!/bin/sh\necho SANDBOX\n')
  fs.mkdirSync(bin)
  fs.symlinkSync(path.join(w, 'helper'), path.join(bin, 'helper'))
  exe(path.join(d, 'safe/token'), '#!/bin/sh\nhelper 2>/dev/null || echo none\n')
  const logs = []
  const ctx = { pathEnv: `${bin}:${d}/safe:/usr/bin:/bin`, roots: [w], home: d, cwd: d, env: {}, log: (m) => logs.push(m) }
  assert.equal((await runCommand(['token'], ctx)).trim(), 'none')
  assert.deepEqual(logs, [`PATH: skipped ${bin}: ${bin}/helper goes through ${w}, which the sandbox can write`])
  // The reason is in the error when the name is found nowhere else.
  const reason = `; skipped ${bin}: ${bin}/helper goes through ${w}, which the sandbox can write`
  assert.throws(() => resolveCommand('helper', ctx), (e) => e.message.endsWith(reason) && /with a symlink through such a place/.test(e.message))
  const filtered = filteredPathInfo(ctx.pathEnv, ctx.roots)
  assert.throws(() => resolveCommand('helper', { ...ctx, pathEnv: '', filtered }), (e) => e.message.endsWith(reason))
  assert.equal(resolveCommand('token', { ...ctx, pathEnv: '', filtered }), path.join(d, 'safe/token'))
})

test('PATH directories are checked on every call, and logged once with onceLog', () => {
  const d = tmp()
  const w = path.join(d, 'w')
  const bin = path.join(d, 'bin')
  exe(path.join(bin, 'tool'))
  fs.mkdirSync(w)
  fs.symlinkSync(path.join(w, 'helper'), path.join(bin, 'helper'))
  const lines = []
  const log = onceLog((m) => lines.push(m))
  assert.equal(filteredPathInfo(bin, [w], log).path, '')
  assert.equal(filteredPathInfo(bin, [w], log).path, '')
  assert.equal(lines.length, 1)
  // Not kept between calls: once the symlink is gone, the directory is used.
  fs.rmSync(path.join(bin, 'helper'))
  assert.deepEqual(filteredPathInfo(bin, [w], log), { path: bin, skipped: [] })
})

test('onceLog passes each line once', () => {
  const lines = []
  const log = onceLog((m) => lines.push(m))
  log('a')
  log('b')
  log('a')
  assert.deepEqual(lines, ['a', 'b'])
})

test('values are parsed by format', () => {
  assert.deepEqual(parseValue('  abc \n', {}), { value: 'abc', expiresAt: undefined })
  assert.throws(() => parseValue(' \n', {}), /empty/)
  const json = JSON.stringify({ a: { t: 'x', e: 123 }, s: '2026-01-01T00:00:00Z' })
  assert.deepEqual(parseValue(json, { format: 'json', tokenField: 'a.t', expiresField: 'a.e' }), { value: 'x', expiresAt: 123 })
  assert.equal(parseValue(json, { format: 'json', tokenField: 'a.t', expiresField: 's' }).expiresAt, Date.parse('2026-01-01T00:00:00Z'))
  assert.throws(() => parseValue(json, { format: 'json', tokenField: 'a.x' }), /a\.x/)
  assert.throws(() => parseValue('nope', { format: 'json', tokenField: 'a' }), /not JSON/)
})

test('value specs are checked', () => {
  assert.deepEqual(valueSpecErrors({ command: ['ghtkn', 'get'], format: 'json', tokenField: 'access_token' }, 'x'), [])
  assert.ok(valueSpecErrors({ command: [] }, 'x').length > 0)
  assert.ok(valueSpecErrors({ command: ['./a'] }, 'x').length > 0)
  assert.ok(valueSpecErrors({ command: ['a'], format: 'json' }, 'x').length > 0)
  assert.ok(valueSpecErrors({ command: ['a'], cacheSeconds: -1 }, 'x').length > 0)
  assert.ok(valueSpecErrors({ command: ['a'], extra: 1 }, 'x').length > 0)
})

test('inject entries are checked', () => {
  const lines = { command: ['tool'] }
  assert.deepEqual(staticErrors({ inject: [{ url: 'https://api.example.com/v1', headerLines: lines }] }), [])
  assert.ok(staticErrors({ inject: [{ url: 'https://api.github.com', headerLines: lines }] }).length > 0)
  assert.ok(staticErrors({ inject: [{ url: 'http://api.example.com', headerLines: lines }] }).length > 0)
  assert.ok(staticErrors({ inject: [{ url: 'https://api.example.com:8443', headerLines: lines }] }).length > 0)
  assert.ok(staticErrors({ inject: [{ url: 'https://a.example.com' }] }).length > 0)
  assert.ok(staticErrors({ inject: [{ url: 'https://a.example.com', urlEnv: 'X', headerLines: lines }] }).length > 0)
  assert.ok(staticErrors({ inject: [{ urlEnv: 'X', headers: [{ name: 'X-A', fixed: 'v', value: lines }] }] }).length > 0)
  assert.ok(staticErrors({ inject: [{ urlEnv: 'X', headers: [{ name: 'X-A', fixed: 'v' }], placeholderEnv: { BASH_ENV: 'x' } }] }).length > 0)
  assert.deepEqual(staticErrors({ inject: [{ urlEnv: 'X', modes: ['exec'], headers: [{ name: 'X-A', fixed: 'v' }] }] }), [])
})

test('runCommand runs the found path with the filtered PATH and the cwd', async () => {
  const d = tmp()
  exe(path.join(d, 'bin/show'), '#!/bin/sh\nprintf "%s|%s|%s" "$PATH" "$(pwd -P)" "$1"\n')
  const out = await runCommand(['show', 'arg'], { pathEnv: `${d}/bin:rel`, roots: [], home: d, cwd: d, env: {} })
  assert.equal(out, `${d}/bin|${d}|arg`)
  exe(path.join(d, 'bin/fail'), '#!/bin/sh\nexit 3\n')
  await assert.rejects(runCommand(['fail'], { pathEnv: `${d}/bin`, roots: [], home: d, cwd: d, env: {} }), /exit 3/)
})

test('CommandValue caches by expiry and cacheSeconds', async () => {
  let calls = 0
  let now = Date.now()
  const realNow = Date.now
  Date.now = () => now
  try {
    const exp = new CommandValue(
      { format: 'json', tokenField: 't', expiresField: 'e' },
      { argv: ['x'], run: async () => (calls++, JSON.stringify({ t: `v${calls}`, e: now + 60 * 60 * 1000 })) },
    )
    assert.equal(await exp.get(), 'v1')
    now += 30 * 60 * 1000
    assert.equal(await exp.get(), 'v1')
    now += 25 * 60 * 1000 // within 10 minutes of the expiry
    assert.equal(await exp.get(), 'v2')

    calls = 0
    const once = new CommandValue({ cacheSeconds: 0 }, { argv: ['x'], run: async () => `h${++calls}` })
    assert.equal(await once.get(), 'h1')
    now += 24 * 60 * 60 * 1000
    assert.equal(await once.get(), 'h1')

    calls = 0
    let fail = false
    const cached = new CommandValue({ cacheSeconds: 60 }, { argv: ['x'], run: async () => {
      if (fail) throw new Error('down')
      return `c${++calls}`
    } })
    assert.equal(await cached.get(), 'c1')
    now += 61 * 1000
    assert.equal(await cached.get(), 'c2')
    fail = true
    now += 61 * 1000
    assert.equal(await cached.get(), 'c2') // the old value on failure
  } finally {
    Date.now = realNow
  }
})

test('header lines and certificate blocks are parsed', () => {
  assert.deepEqual(headerLines('A: 1\r\nbad\n B : x:y \n'), [['A', '1'], ['B', 'x:y']])
  const pem = '-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----'
  assert.deepEqual(certificateBlocks(`junk\n${pem}\n-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n${pem}`), [pem, pem])
})

test('execFailure tells why a command did not end with an exit code', async () => {
  const errOf = (file, args, opts = {}) =>
    new Promise((resolve) => {
      execFile(file, args, { encoding: 'buffer', ...opts }, (err) => resolve(err ?? undefined)).stdin?.end()
    })
  const dir = tmp()
  const noExec = path.join(dir, 'gpg')
  fs.writeFileSync(noExec, '#!/bin/sh\n', { mode: 0o644 })
  assert.equal(execFailure(await errOf(noExec, []), noExec), `cannot run ${noExec}: EACCES`)
  assert.equal(
    execFailure(await errOf('/bin/sh', ['-c', 'kill -TERM $$']), '/bin/sh'),
    '/bin/sh was killed by SIGTERM',
  )
  assert.equal(
    execFailure(await errOf('/bin/sh', ['-c', 'head -c 200 /dev/zero'], { maxBuffer: 100 }), '/bin/sh'),
    '/bin/sh was stopped because its output was too large',
  )
  assert.equal(execFailure(await errOf('/bin/sh', ['-c', 'exit 2']), '/bin/sh'), undefined)
  assert.equal(execFailure(await errOf('/bin/sh', ['-c', 'exit 0']), '/bin/sh'), undefined)
  assert.equal(execFailure(new Error('x'), '/bin/sh'), '/bin/sh failed')
})

test('gpgProgramFrom decides the gpg program as git does', () => {
  assert.equal(gpgProgramFrom(''), 'gpg')
  assert.equal(gpgProgramFrom('gpg.program\n/a\0'), '/a')
  assert.equal(gpgProgramFrom('gpg.openpgp.program\n/b\0'), '/b')
  // Synonyms: the last one wins.
  assert.equal(gpgProgramFrom('gpg.program\n/a\0gpg.openpgp.program\n/b\0'), '/b')
  assert.equal(gpgProgramFrom('gpg.openpgp.program\n/b\0gpg.program\n/a\0'), '/a')
  assert.equal(gpgProgramFrom('gpg.program\n/a\0gpg.program\n/c\0'), '/c')
  // Spaces and line breaks in a value are kept; the ends are trimmed.
  assert.equal(gpgProgramFrom('gpg.program\n /opt/my gpg \0'), '/opt/my gpg')
  assert.equal(gpgProgramFrom('gpg.program\n/a\nb\0'), '/a\nb')
  // git fails to sign: an empty last value, or a key without a value anywhere.
  assert.equal(gpgProgramFrom('gpg.program\n\0'), '')
  assert.equal(gpgProgramFrom('gpg.program\n/a\0gpg.openpgp.program\n  \0'), '')
  assert.equal(gpgProgramFrom('gpg.program\0'), '')
  assert.equal(gpgProgramFrom('gpg.program\0gpg.program\n/a\0'), '')
  // An empty value before a later one is overwritten, as in git.
  assert.equal(gpgProgramFrom('gpg.program\n\0gpg.program\n/a\0'), '/a')
})

test('gpgProgramFrom reads the keys git reads from git config', async () => {
  const dir = tmp()
  const file = path.join(dir, 'gitconfig')
  const programOf = (text) => {
    fs.writeFileSync(file, text)
    return new Promise((resolve) => {
      execFile(
        '/usr/bin/git',
        ['config', '--file', file, '-z', '--get-regexp', GPG_PROGRAM_REGEXP],
        { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } },
        (err, stdout) => resolve(err ? (err.code === 1 ? 'gpg' : `error ${err.code}`) : gpgProgramFrom(stdout)),
      )
    })
  }
  assert.equal(await programOf('[user]\n\tname = x\n'), 'gpg')
  assert.equal(await programOf('[gpg]\n\tprogram = /a\n[gpg "openpgp"]\n\tprogram = /opt/my gpg\n'), '/opt/my gpg')
  assert.equal(await programOf('[gpg "openpgp"]\n\tprogram = /b\n[GPG]\n\tProgram = /a\n'), '/a')
  // The subsection is case sensitive in git; the old [gpg.openpgp] form is lowercased.
  assert.equal(await programOf('[gpg "OpenPGP"]\n\tprogram = /b\n'), 'gpg')
  assert.equal(await programOf('[gpg.openpgp]\n\tprogram = /b\n'), '/b')
  assert.equal(await programOf('[gpg]\n\tprogram\n[gpg]\n\tprogram = /a\n'), '')
  assert.equal(await programOf('[gpg]\n\tprogram =\n'), '')
  assert.equal(await programOf('[gpg]\n\tprogram = "/a\\nb"\n'), '/a\nb')
})

test('startConfigFiles lists the files git config reads first', () => {
  const ctx = { home: '/h', cwd: '/s' }
  assert.deepEqual(startConfigFiles({ ...ctx, env: {} }), ['/h/.config/git/config', '/h/.gitconfig'])
  assert.deepEqual(startConfigFiles({ ...ctx, env: { XDG_CONFIG_HOME: '' } }), ['/h/.config/git/config', '/h/.gitconfig'])
  assert.deepEqual(startConfigFiles({ ...ctx, env: { XDG_CONFIG_HOME: '/x' } }), ['/x/git/config', '/h/.gitconfig'])
  assert.deepEqual(startConfigFiles({ ...ctx, env: { XDG_CONFIG_HOME: 'rel' } }), ['/s/rel/git/config', '/h/.gitconfig'])
  // GIT_CONFIG_GLOBAL replaces both; git expands no "~" in it.
  assert.deepEqual(startConfigFiles({ ...ctx, env: { GIT_CONFIG_GLOBAL: '/g', XDG_CONFIG_HOME: '/x' } }), ['/g'])
  assert.deepEqual(startConfigFiles({ ...ctx, env: { GIT_CONFIG_GLOBAL: '~/g' } }), ['/s/~/g'])
  assert.deepEqual(startConfigFiles({ ...ctx, env: { GIT_CONFIG_GLOBAL: '' } }), [])
  // GIT_CONFIG_SYSTEM is checked whatever GIT_CONFIG_NOSYSTEM is.
  assert.deepEqual(startConfigFiles({ ...ctx, env: { GIT_CONFIG_GLOBAL: '', GIT_CONFIG_SYSTEM: '/sys', GIT_CONFIG_NOSYSTEM: '0' } }), ['/sys'])
  assert.deepEqual(startConfigFiles({ ...ctx, env: { GIT_CONFIG_GLOBAL: '', GIT_CONFIG_SYSTEM: '' } }), [])
})

test('signingConfigFrom decides the key and gpg, and refuses files the sandbox can write', () => {
  const rec = (origin, key, value) => `global\0${origin}\0${key}${value === undefined ? '' : `\n${value}`}\0`
  const checked = []
  const bad = new Set()
  const ctx = {
    env: { GIT_CONFIG_GLOBAL: '/h/.gitconfig' },
    home: '/h',
    cwd: '/s',
    check: (p) => {
      checked.push(p)
      return bad.has(p) ? 'bad' : undefined
    },
  }
  const of = (stdout, code = 0) => signingConfigFrom({ code, stdout }, ctx)
  const g = 'file:/h/.gitconfig'
  assert.deepEqual(of(rec(g, 'user.signingkey', 'K')), { signingKey: 'K', gpgProgram: 'gpg' })
  assert.deepEqual(of(rec(g, 'user.signingkey', 'A') + rec('file:/h/x', 'user.signingkey', ' B ') + rec(g, 'gpg.program', '/p')), { signingKey: 'B', gpgProgram: '/p' })
  assert.deepEqual(of(rec(g, 'gpg.openpgp.program', '/o') + rec(g, 'user.signingkey', 'K')), { signingKey: 'K', gpgProgram: '/o' })
  // No match (exit 1): the start files are still checked.
  checked.length = 0
  assert.deepEqual(of('', 1), { error: 'user.signingkey is not set outside the sandbox' })
  assert.deepEqual(checked, ['/h/.gitconfig'])
  // A key without a value anywhere, or an empty last value.
  assert.equal(of(rec(g, 'user.signingkey') + rec(g, 'user.signingkey', 'K')).error, 'user.signingkey is not set outside the sandbox')
  assert.equal(of(rec(g, 'user.signingkey', 'K') + rec(g, 'user.signingkey', ' ')).error, 'user.signingkey is not set outside the sandbox')
  assert.equal(of(rec(g, 'user.signingkey', 'K') + rec(g, 'gpg.program', '')).error, 'gpg: gpg.program or gpg.openpgp.program in your git config is empty or has no value')
  assert.equal(of(rec(g, 'user.signingkey', 'K') + rec(g, 'gpg.program')).error, 'gpg: gpg.program or gpg.openpgp.program in your git config is empty or has no value')
  // Include targets, matched or not: "~/", absolute, relative to the file git opened (".." kept).
  checked.length = 0
  of(rec(g, 'include.path', '~/a') + rec(g, 'includeif.gitdir:~/w/.path', '/b') + rec('file:/h/d/link/c', 'include.path', '../e') + rec(g, 'user.signingkey', 'K'))
  assert.deepEqual(checked, ['/h/.gitconfig', '/h/.gitconfig', '/h/a', '/h/.gitconfig', '/b', '/h/d/link/c', '/h/d/link/../e', '/h/.gitconfig'])
  // A relative origin is relative to cwd, as is the include in it.
  checked.length = 0
  of(rec('file:rel/cfg', 'include.path', 'i'))
  assert.deepEqual(checked, ['/h/.gitconfig', '/s/rel/cfg', '/s/rel/i'])
  // An include from the command line is checked too.
  checked.length = 0
  of(`command\0command line:\0include.path\n/w/cmd\0`)
  assert.deepEqual(checked, ['/h/.gitconfig', '/w/cmd'])
  assert.equal(of(`command\0command line:\0include.path\nrel\0`).error, 'your git config includes rel from the command line')
  // Includes local-sandbox does not resolve.
  assert.equal(of(rec(g, 'include.path', '~user/x')).error, 'your git config includes ~user/x, which local-sandbox does not resolve')
  assert.equal(of(rec(g, 'include.path', '%(prefix)/x')).error, 'your git config includes %(prefix)/x, which local-sandbox does not resolve')
  assert.match(of(`global\0blob:abc\0user.signingkey\nK\0`).error, /comes from blob:abc/)
  // Refusals, the first one in order: start files, then each record's file, then its include.
  bad.add('/h/.gitconfig')
  assert.equal(of(rec('file:/w/x', 'user.signingkey', 'K')).error, 'your git config reads /h/.gitconfig: bad')
  bad.clear()
  bad.add('/w/x')
  assert.equal(of(rec('file:/w/x', 'user.signingkey', 'K')).error, 'your git config reads /w/x: bad')
  assert.equal(of(rec(g, 'include.path', '/w/x') + rec(g, 'user.signingkey', 'K')).error, 'your git config reads /w/x: bad')
  bad.clear()
})

test('configFileError refuses files the sandbox can write, link by link', () => {
  const dir = tmp()
  const w = path.join(dir, 'w')
  fs.mkdirSync(w)
  fs.mkdirSync(path.join(dir, 'safe/sub'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'safe/cfg'), '')
  fs.writeFileSync(path.join(w, 'cfg'), '')
  const roots = [w]
  assert.equal(configFileError(path.join(dir, 'safe/cfg'), roots), undefined)
  // Missing: fine unless its directory is writable.
  assert.equal(configFileError(path.join(dir, 'safe/missing'), roots), undefined)
  assert.match(configFileError(path.join(w, 'missing'), roots), /which the sandbox can write/)
  assert.match(configFileError(path.join(w, 'cfg'), roots), /which the sandbox can write/)
  // A link (also a dangling one) into a writable directory.
  fs.symlinkSync(path.join(w, 'cfg'), path.join(dir, 'safe/l1'))
  fs.symlinkSync(path.join(w, 'later'), path.join(dir, 'safe/l2'))
  assert.match(configFileError(path.join(dir, 'safe/l1'), roots), /which the sandbox can write/)
  assert.match(configFileError(path.join(dir, 'safe/l2'), roots), /which the sandbox can write/)
  // ".." after a symlinked directory means what it means to the OS (path.join would fold it).
  fs.symlinkSync(path.join(w, 'sub'), path.join(dir, 'safe/dl'))
  fs.mkdirSync(path.join(w, 'sub'))
  assert.match(configFileError(`${dir}/safe/dl/../cfg`, roots), /which the sandbox can write/)
  assert.equal(configFileError('/dev/null', roots), undefined)
  assert.match(configFileError(path.join(dir, 'safe/sub'), roots), /is not a file/)
})

test('signingConfigFrom reads git config as git does outside a repository', async () => {
  const dir = tmp()
  const home = path.join(dir, 'home')
  const w = path.join(dir, 'w')
  const state = path.join(dir, 'state')
  fs.mkdirSync(path.join(home, '.config/git'), { recursive: true })
  fs.mkdirSync(w)
  fs.mkdirSync(state)
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: dir }
  const read = () =>
    new Promise((resolve) => {
      execFile(
        '/usr/bin/git',
        ['config', '-z', '--show-origin', '--show-scope', '--get-regexp', SIGNING_CONFIG_REGEXP],
        { encoding: 'utf8', cwd: state, env },
        (err, stdout) => {
          const code = err ? err.code : 0
          resolve(code === 0 || code === 1 ? signingConfigFrom({ code, stdout }, { env, home, cwd: state, check: (p) => configFileError(p, [w]) }) : { git: code })
        },
      )
    })
  // XDG with ~/.gitconfig, and a nested include.
  fs.writeFileSync(path.join(home, '.config/git/config'), '[user]\n\tsigningkey = XDG\n')
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = x\n[include]\n\tpath = inc\n[include]\n\tpath = ~/.gitconfig.local\n')
  fs.writeFileSync(path.join(home, 'inc'), '[gpg]\n\tprogram = /opt/gpg\n')
  assert.deepEqual(await read(), { signingKey: 'XDG', gpgProgram: '/opt/gpg' })
  // An include in a place the sandbox can write, whatever it holds.
  fs.writeFileSync(path.join(w, 'aliases'), '[alias]\n\tst = status\n')
  fs.appendFileSync(path.join(home, 'inc'), `[include]\n\tpath = ${w}/aliases\n`)
  assert.match((await read()).error, /reads .*\/w\/aliases: .* which the sandbox can write/)
  // An unmatched includeIf is checked too.
  fs.writeFileSync(path.join(home, 'inc'), `[includeIf "gitdir:~/nowhere/"]\n\tpath = ${w}/aliases\n`)
  assert.match((await read()).error, /which the sandbox can write/)
})

test('signReply adds the reason after what gpg printed, on a line of its own', () => {
  const decode = (o) => ({
    code: o.code,
    stdout: Buffer.from(o.stdout, 'base64'),
    stderr: Buffer.from(o.stderr, 'base64').toString(),
  })
  const result = (stderr) => ({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr) })
  // Ended with an exit code: gpg's stderr as it is.
  assert.deepEqual(decode(signReply({ code: 2, stdout: Buffer.from('sig'), stderr: Buffer.from('bad key') }, undefined)), {
    code: 2,
    stdout: Buffer.from('sig'),
    stderr: 'bad key',
  })
  assert.equal(decode(signReply(result(''), 'gpg was killed by SIGTERM')).stderr, 'local-sandbox: gpg: gpg was killed by SIGTERM\n')
  assert.equal(
    decode(signReply(result('partial\n'), 'gpg was killed by SIGTERM')).stderr,
    'partial\nlocal-sandbox: gpg: gpg was killed by SIGTERM\n',
  )
  assert.equal(
    decode(signReply(result('partial'), 'gpg was killed by SIGTERM')).stderr,
    'partial\nlocal-sandbox: gpg: gpg was killed by SIGTERM\n',
  )
})

test('signReply keeps the bytes of stdout and stderr', () => {
  const stdout = Buffer.from([0x00, 0xff, 0xfe, 0x0a])
  const stderr = Buffer.from([0xc3, 0x28, 0xff])
  const r = signReply({ code: 0, stdout, stderr }, undefined)
  assert.equal(r.code, 0)
  assert.deepEqual(Buffer.from(r.stdout, 'base64'), stdout)
  assert.deepEqual(Buffer.from(r.stderr, 'base64'), stderr)
  const failed = signReply({ code: 1, stdout, stderr }, 'gpg failed')
  assert.deepEqual(
    Buffer.from(failed.stderr, 'base64'),
    Buffer.concat([stderr, Buffer.from('\nlocal-sandbox: gpg: gpg failed\n')]),
  )
})

test('signReply says why gpg could not start', async () => {
  const dir = tmp()
  const gpg = path.join(dir, 'gpg')
  fs.writeFileSync(gpg, '#!/bin/sh\n', { mode: 0o644 })
  // As runFile: Buffers, and code 1 when err.code is not a number.
  const r = await new Promise((resolve) => {
    execFile(gpg, [], { encoding: 'buffer' }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr, err })
    }).stdin?.end()
  })
  const reply = signReply(r, execFailure(r.err, gpg))
  assert.equal(reply.code, 1)
  assert.equal(Buffer.from(reply.stdout, 'base64').length, 0)
  assert.equal(Buffer.from(reply.stderr, 'base64').toString(), `local-sandbox: gpg: cannot run ${gpg}: EACCES\n`)
})

test('runFile returns the result of a command that does not read all of its input', async () => {
  const input = Buffer.alloc(1024 * 1024, 0x61)
  // Ends without reading stdin: the write fails with EPIPE, which must not
  // be thrown (it would end the launcher).
  const r = await runFile('/bin/sh', ['-c', 'exit 3'], { input })
  assert.equal(r.code, 3)
  assert.equal(r.stdinError?.code, 'EPIPE')
  assert.equal(execFailure(r.err, '/bin/sh'), undefined)

  const cat = await runFile('/bin/cat', [], { input })
  assert.equal(cat.code, 0)
  assert.ok(cat.stdout.equals(input))
  assert.equal(cat.stdinError, undefined)

  const none = await runFile('/bin/sh', ['-c', 'exit 0'])
  assert.equal(none.code, 0)
  assert.equal(none.stdinError, undefined)
})

test('caCerts leave out duplicates and the standard roots', async () => {
  const d = tmp()
  const pem = (body, nl = '\n') => ['-----BEGIN CERTIFICATE-----', ...body, '-----END CERTIFICATE-----'].join(nl)
  const a = pem(['AAAABBBB', 'CCCC'])
  const b = pem(['DDDDEEEE'])
  const c = pem(['FFFFGGGG'])
  const write = (name, ...blocks) => {
    fs.writeFileSync(path.join(d, name), blocks.join('\n') + '\n')
    return { path: path.join(d, name) }
  }
  const logs = []
  const collect = (...caCerts) => collectCaCerts({ caCerts }, { roots: [], home: d, log: (m) => logs.push(m) })
  // Within an element, between elements, and with other line breaks.
  assert.deepEqual(
    await collect(write('1.pem', a, b, a), write('2.pem', pem(['AAAA', 'BBBBCCCC'], '\r\n'), c), write('3.pem', b)),
    [a, b, c],
  )
  // Standard roots.
  assert.deepEqual(await collect(write('4.pem', rootCertificates[0], a, rootCertificates.at(-1))), [a])
  assert.deepEqual(await collect(write('5.pem', ...rootCertificates)), [])
  assert.deepEqual(logs, [])
})

test('the checks of commands and files see the places of the history', async () => {
  const d = tmp()
  const notes = path.join(d, 'notes')
  exe(path.join(notes, 'bin/tool'), '#!/bin/sh\necho old\n')
  exe(path.join(d, 'safe/tool'), '#!/bin/sh\necho safe\n')
  fs.writeFileSync(path.join(notes, 'cfg'), '')
  const history = { version: 1, extraWrite: [{ dir: notes, files: ['*'] }] }
  const places = writablePlaces({}, d, history)
  assert.match(linkChainError(path.join(notes, 'bin/tool'), places), /goes through .*\/notes\/bin, where the sandbox could write before \(extraWrite dir .*\/notes, files \*\)/)
  assert.match(configFileError(path.join(notes, 'cfg'), places), /where the sandbox could write before/)
  assert.equal(filteredPath(`${notes}/bin:${d}/safe`, places), `${d}/safe`)
  assert.equal(resolveCommand('tool', { pathEnv: `${notes}/bin:${d}/safe`, roots: places, home: d }), path.join(d, 'safe/tool'))
  const logs = []
  fs.writeFileSync(path.join(notes, 'ca.pem'), '')
  await collectCaCerts({ caCerts: [{ path: path.join(notes, 'ca.pem') }] }, { roots: places, home: d, log: (m) => logs.push(m) })
  assert.match(logs[0], /caCerts\[0\]: .*where the sandbox could write before/)
})

test('runCommand reads the history again for each run', async () => {
  const d = tmp()
  const notes = path.join(d, 'notes')
  exe(path.join(notes, 'bin/tool'), '#!/bin/sh\nprintf "%s" "$PATH"\n')
  exe(path.join(d, 'safe/env'), '#!/bin/sh\n')
  let history = { version: 1, extraWrite: [] }
  const ctx = { pathEnv: `${notes}/bin:${d}/safe`, roots: writablePlaces({}, d, history), readHistory: () => history, home: d, cwd: d, env: {} }
  assert.equal(await runCommand(['tool'], ctx), `${notes}/bin:${d}/safe`)
  // An entry added since the start: the command and the PATH of the child.
  history = { version: 1, extraWrite: [{ dir: notes, files: ['bin'] }] }
  assert.throws(() => runCommand(['tool'], ctx), /not found in PATH/)
  assert.throws(() => runCommand([path.join(notes, 'bin/tool')], ctx), /where the sandbox could write before/)
  // The history cannot be read: this run fails.
  ctx.readHistory = () => {
    throw new Error('cannot use the history')
  }
  assert.throws(() => runCommand([path.join(d, 'safe/env')], ctx), /cannot use the history/)
})

test('PATH directories in which the history let the sandbox create files are skipped, whatever is in them', () => {
  const d = tmp()
  const notes = path.join(d, 'notes')
  const bin = path.join(notes, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  exe(path.join(d, 'safe/tool'))
  fs.mkdirSync(path.join(d, 'foo'))
  fs.symlinkSync(path.join(bin, 'sub'), path.join(d, 'foo/link'))
  fs.mkdirSync(path.join(bin, 'sub'))
  const places = (dir, files) => writablePlaces({}, d, { version: 1, extraWrite: [{ dir, files }] })
  const logs = []
  // The recorded dir itself, empty now: the sandbox could create a command there later.
  const r = filteredPathInfo(`${bin}:${d}/safe`, places(bin, ['*']), (m) => logs.push(m))
  assert.equal(r.path, `${d}/safe`)
  assert.equal(r.skipped[0].reason, `${bin} is ${bin}, in which the sandbox could create files before (extraWrite dir ${bin}, files *); move it out of PATH, or if you have checked what is there, remove ${historyPath(d)} to forget the earlier entries`)
  assert.equal(logs.length, 1)
  // Below the recorded dir, with the first segments of a longer pattern.
  assert.equal(filteredPath(`${bin}:${d}/safe`, places(notes, ['b*/*'])), `${d}/safe`)
  assert.equal(filteredPath(`${bin}:${d}/safe`, places(notes, ['x/*'])), `${bin}:${d}/safe`)
  // Patterns naming only what is below the dir's entries: kept (srt allows
  // nothing directly in it). No pattern: kept.
  assert.equal(filteredPath(`${notes}:${d}/safe`, places(notes, ['*/x'])), `${notes}:${d}/safe`)
  assert.equal(filteredPath(`${bin}:${d}/safe`, places(notes, ['bin/sub/*'])), `${bin}:${d}/safe`)
  assert.equal(filteredPath(`${bin}:${d}/safe`, places(bin, ['sub/*'])), `${bin}:${d}/safe`)
  assert.equal(filteredPath(`${notes}:${d}/safe`, places(notes, [])), `${notes}:${d}/safe`)
  // ".." after a symlink is taken as the OS takes it: foo/link/.. is bin.
  assert.equal(filteredPath(`${d}/foo/link/..:${d}/safe`, places(bin, ['*.sh'])), `${d}/safe`)
  // Without the history: kept.
  assert.equal(filteredPath(`${bin}:${d}/safe`, writablePlaces({}, d, { version: 1, extraWrite: [] })), `${bin}:${d}/safe`)
})

// The launcher log keeps the lines written before the launcher stops itself
// (fatal), and the launcher does not depend on the log.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { makeTmpdir } from './tmpdir.mjs'

const repo = path.join(import.meta.dirname, '..')

// A copy of the source tree with a VERSION, which the launcher reads from the
// directory above lib/.
function srcDir() {
  const d = makeTmpdir('sbx-log-src-')
  fs.cpSync(path.join(repo, 'lib'), path.join(d, 'lib'), { recursive: true })
  fs.copyFileSync(path.join(repo, 'config.json'), path.join(d, 'config.json'))
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(d, 'node_modules'))
  fs.writeFileSync(path.join(d, 'VERSION'), 'v0.0.0\n')
  return d
}

// A HOME with a user config whose GitHub token command fails.
function home() {
  const h = makeTmpdir('sbx-log-home-')
  const dir = path.join(h, '.config/local-sandbox')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ github: { orgs: ['o'], token: { command: ['false'] } } }))
  return h
}

const logDir = (h) => path.join(h, '.local/state/local-sandbox/log')
const logFile = (h) => path.join(logDir(h), 'launcher.log')

function run(src, h, args, env = {}) {
  const e = { ...process.env, HOME: h, SBX_WORKDIR: '', ...env }
  // Not the config of the user running the tests.
  delete e.XDG_CONFIG_HOME
  delete e.SBX_ORGS
  return spawnSync(process.execPath, [path.join(src, 'lib/launcher.mjs'), ...args], { env: e, encoding: 'utf8', timeout: 60_000 })
}

// The lines of the log without the time and the pid.
function logLines(h) {
  return fs
    .readFileSync(logFile(h), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => l.replace(/^\S+ \[\d+\] /, ''))
}

const src = srcDir()
const tokenArgs = ['--mode=exec', '--', 'true']

test('a fatal before anything is logged creates the log with the fatal line', () => {
  const h = home()
  const r = run(src, h, ['--bogus'])
  assert.equal(r.status, 1)
  assert.equal(r.stderr, 'sandbox: unknown option: --bogus\n')
  assert.deepEqual(logLines(h), ['fatal: unknown option: --bogus'])
  assert.equal(fs.statSync(logFile(h)).mode & 0o777, 0o600)
})

test('a fatal escapes the controls on stderr and in the log', () => {
  const h = home()
  const r = run(src, h, ['--\x1b]0;x\x07\x9b2J'])
  assert.equal(r.status, 1)
  assert.equal(r.stderr, 'sandbox: unknown option: --\\x1B]0;x\\x07\\u009B2J\n')
  assert.deepEqual(logLines(h), ['fatal: unknown option: --\\x1B]0;x\\x07\\u009B2J'])
})

test('a fatal keeps the lines logged before it', () => {
  const h = home()
  const r = run(src, h, tokenArgs)
  assert.equal(r.status, 1)
  assert.equal(r.stderr, 'sandbox: SBX_WORKDIR is not set; run sclaude or sbx\n')
  assert.deepEqual(logLines(h), [`config ${path.join(h, '.config/local-sandbox/config.json')}`, 'fatal: SBX_WORKDIR is not set; run sclaude or sbx'])
})

test('a fatal after the log is open keeps the lines logged before it, in order', () => {
  const h = home()
  const r = run(src, h, tokenArgs, { SBX_WORKDIR: h })
  assert.equal(r.status, 1)
  assert.equal(r.stderr, 'sandbox: cannot get the GitHub token of o\n')
  const lines = logLines(h)
  assert.equal(lines[0], `config ${path.join(h, '.config/local-sandbox/config.json')}`)
  assert.match(lines.at(-2), /^cannot get the GitHub token of o: /)
  assert.equal(lines.at(-1), 'fatal: cannot get the GitHub token of o')
})

test('the launcher stops with only its reason when the log cannot be opened', () => {
  const h = home()
  fs.mkdirSync(logFile(h), { recursive: true })
  const r = run(src, h, tokenArgs, { SBX_WORKDIR: h })
  assert.equal(r.status, 1)
  assert.equal(r.stderr, 'sandbox: cannot get the GitHub token of o\n')
})

test('the launcher stops with only its reason when the log directory cannot be made', () => {
  const h = home()
  fs.mkdirSync(path.dirname(logDir(h)), { recursive: true })
  fs.writeFileSync(logDir(h), '')
  const r = run(src, h, ['--bogus'])
  assert.equal(r.status, 1)
  assert.equal(r.stderr, 'sandbox: unknown option: --bogus\n')
})

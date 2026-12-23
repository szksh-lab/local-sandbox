import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { envOf, claudeArgs, outsideOnlyDeny, sandboxSettings, systemPrompt } from '../lib/claude-args.mjs'

const repos = '/Users/u/.local/share/local-sandbox/repos/github.com'
const prompt = '/Users/u/.local/state/local-sandbox/system-prompt.md'

test('claudeArgs adds the repos dir and the guide before the user arguments', () => {
  const a = claudeArgs(['fix the bug'], repos, prompt)
  assert.deepEqual(a, ['--add-dir', repos, '--append-system-prompt-file', prompt, 'fix the bug'])
  assert.equal(claudeArgs([], repos, prompt).length, 4)
  assert.match(systemPrompt(repos), /SBX_REPOS/)
})

test('claudeArgs leaves subcommands alone', () => {
  for (const sub of ['mcp', 'doctor', 'plugin', 'update']) {
    assert.deepEqual(claudeArgs([sub, 'list'], repos, prompt), [sub, 'list'])
  }
  // Not a subcommand when it is not the first argument.
  assert.equal(claudeArgs(['--resume', 'mcp'], repos, prompt)[0], '--add-dir')
})

test('outsideOnlyDeny', () => {
  for (const r of [
    'Bash(cd ~/.local/share/local-sandbox/*)',
    'Edit(//Users/u/.local/share/local-sandbox/**)',
    'Bash(git -C /tmp/claude/*)',
    'Bash(git -C /tmp/claude)',
    'Bash(cd /tmp/claude)',
    'Bash(cd /tmp/claude:*)',
    'Bash(cd /tmp/claude *)',
    'Bash(cd /private/tmp/claude/*)',
    'Bash(cd "/tmp/claude")',
    "Bash(cd '/tmp/claude')",
    'Edit(//tmp/claude/**)',
    '/tmp/claude',
  ]) {
    assert.equal(outsideOnlyDeny(r), true, r)
  }
  for (const r of ['Bash(rm -rf *)', 'Bash(cd /tmp/claude-502/*)', 'Read(~/.aws/**)', 42]) {
    assert.equal(outsideOnlyDeny(r), false, String(r))
  }
})

test('sandboxSettings drops only the outside deny rules', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-'))
  const f = path.join(dir, 'settings.json')
  assert.deepEqual(sandboxSettings(f), {})
  fs.writeFileSync(
    f,
    JSON.stringify({
      model: 'x',
      permissions: { allow: ['Bash(ls)'], deny: ['Read(~/.aws/**)', 'Bash(git -C ~/.local/share/local-sandbox/*)', 'Bash(cd /tmp/claude)'] },
    }),
  )
  assert.deepEqual(sandboxSettings(f), { model: 'x', permissions: { allow: ['Bash(ls)'], deny: ['Read(~/.aws/**)'] } })
  fs.writeFileSync(f, '{ broken')
  assert.throws(() => sandboxSettings(f), /cannot parse/)
  fs.writeFileSync(f, '[]')
  assert.throws(() => sandboxSettings(f), /not a JSON object/)
  fs.rmSync(dir, { recursive: true })
})

test('envOf prefers the env of settings.json', () => {
  assert.equal(envOf({ env: { ANTHROPIC_BASE_URL: 'https://a/x' } }, { ANTHROPIC_BASE_URL: 'https://b/y' }, 'ANTHROPIC_BASE_URL'), 'https://a/x')
  assert.equal(envOf({}, { ANTHROPIC_BASE_URL: 'https://b/y' }, 'ANTHROPIC_BASE_URL'), 'https://b/y')
  assert.equal(envOf({ env: { ANTHROPIC_BASE_URL: '' } }, {}, 'ANTHROPIC_BASE_URL'), undefined)
  assert.equal(envOf({ env: { ANTHROPIC_BASE_URL: 1 } }, {}, 'ANTHROPIC_BASE_URL'), undefined)
})

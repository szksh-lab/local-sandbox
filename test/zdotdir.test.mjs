import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pidAlive, prepareZdotdir, removeStaleZdotdirs } from '../lib/zdotdir.mjs'

function tmpDir() {
  return path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-zdotdir-'))), 'zdotdir')
}

test('prepareZdotdir writes .zshenv and .zshrc in a directory of its own', () => {
  const parent = tmpDir()
  const dir = prepareZdotdir({ parent, pid: 123, rc: 'export A=1\n' })
  assert.equal(path.dirname(dir), parent)
  assert.match(path.basename(dir), /^123-[0-9a-f]{16}$/)
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  for (const name of ['.zshenv', '.zshrc']) {
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'export A=1\n')
    assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o644)
  }
})

test('prepareZdotdir gives the same pid another directory', () => {
  const parent = tmpDir()
  const a = prepareZdotdir({ parent, pid: 123, rc: 'export A=1\n' })
  const b = prepareZdotdir({ parent, pid: 123, rc: 'export A=2\n' })
  assert.notEqual(a, b)
  assert.equal(fs.readFileSync(path.join(a, '.zshenv'), 'utf8'), 'export A=1\n')
  assert.equal(fs.readFileSync(path.join(b, '.zshenv'), 'utf8'), 'export A=2\n')
})

test('removeStaleZdotdirs removes only the directories of launchers not running', () => {
  const parent = tmpDir()
  const dead = prepareZdotdir({ parent, pid: 10, rc: '' })
  const running = prepareZdotdir({ parent, pid: 20, rc: '' })
  // The shared files of older versions, and entries of other shapes.
  fs.writeFileSync(path.join(parent, '.zshenv'), 'old')
  fs.writeFileSync(path.join(parent, '.zshrc'), 'old')
  fs.mkdirSync(path.join(parent, '30'))
  fs.mkdirSync(path.join(parent, '30-xyz'))
  fs.writeFileSync(path.join(parent, '40-0123456789abcdef'), '')
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-zdotdir-target-'))
  fs.symlinkSync(target, path.join(parent, '50-0123456789abcdef'))
  const asked = []
  removeStaleZdotdirs({
    parent,
    alive: (pid) => {
      asked.push(pid)
      return pid === 20
    },
  })
  assert.deepEqual(asked.sort(), [10, 20])
  assert.equal(fs.existsSync(dead), false)
  assert.equal(fs.existsSync(running), true)
  assert.deepEqual(
    fs.readdirSync(parent).sort(),
    ['.zshenv', '.zshrc', '30', '30-xyz', '40-0123456789abcdef', '50-0123456789abcdef', path.basename(running)].sort(),
  )
  assert.equal(fs.existsSync(target), true)
})

test('removeStaleZdotdirs does nothing without the directory', () => {
  removeStaleZdotdirs({ parent: tmpDir(), alive: () => false })
})

test('pidAlive', () => {
  assert.equal(pidAlive(process.pid), true)
  // pid 1 (launchd) belongs to root: EPERM.
  assert.equal(pidAlive(1), true)
})

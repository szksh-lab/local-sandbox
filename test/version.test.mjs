import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { readVersion } from '../lib/version.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-version-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

test('readVersion reads VERSION', () => {
  fs.writeFileSync(path.join(dir, 'VERSION'), 'v1.2.3\n')
  assert.equal(readVersion(dir), 'v1.2.3')
})

test('readVersion refuses names that are not versions', () => {
  for (const v of ['', 'probe', 'local-sandbox', '1.2.3', 'v1/x', 'v1"', 'v1\nv2', `v1${'0'.repeat(100)}`]) {
    fs.writeFileSync(path.join(dir, 'VERSION'), v)
    assert.throws(() => readVersion(dir), /unexpected version/, v)
  }
})

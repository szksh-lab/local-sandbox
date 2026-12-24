// Temporary directories of a test file, removed after all its tests, passed or failed.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after } from 'node:test'

const made = []

// Called at the top level, so it runs once after every test of the file that imports this.
after(() => {
  const errors = []
  for (const p of made) {
    try {
      // force: a test may have removed it already.
      fs.rmSync(p, { recursive: true, force: true })
    } catch (e) {
      errors.push(e)
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, `could not remove ${errors.length} temporary directories`)
  }
})

// A new directory under os.tmpdir(), named prefix followed by random characters.
export function makeTmpdir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  made.push(d)
  return d
}

// Removes p with the directories of makeTmpdir, for what a test makes outside of them.
export function removeAfter(p) {
  made.push(p)
}

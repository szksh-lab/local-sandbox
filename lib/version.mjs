import fs from 'node:fs'
import path from 'node:path'

// The version of an install directory. It names a marker file (see
// markerRules) and is written in the sandbox's profile, so nothing else is
// accepted. bin/sbx-ps has the same pattern.
export const VERSION_REGEXP = /^v[0-9][0-9A-Za-z.+-]{0,99}$/

export function readVersion(srcDir) {
  const file = path.join(srcDir, 'VERSION')
  const version = fs.readFileSync(file, 'utf8').replace(/\n$/, '')
  if (!VERSION_REGEXP.test(version)) throw new Error(`${file} has an unexpected version`)
  return version
}

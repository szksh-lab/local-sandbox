// Collect the CA certificates of caCerts into one file for the launcher's
// upstream TLS (NODE_EXTRA_CA_CERTS) and the sandbox (srt adds the file of
// NODE_EXTRA_CA_CERTS to the sandbox's trust bundle).
// Run by start.sh before the launcher: NODE_EXTRA_CA_CERTS is read only at
// startup. Also checks the config early. Usage: collect-ca <output file>
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig, writableRoots } from './config.mjs'
import { SRC_DIR } from './src-dir.mjs'
import { collectCaCerts, onceLog } from './values.mjs'

const HOME = os.homedir()
const STATE = path.join(HOME, '.local/state/local-sandbox')
const out = process.argv[2]
if (!out || !path.isAbsolute(out)) {
  process.stderr.write('usage: collect-ca <absolute output file>\n')
  process.exit(2)
}

let config
try {
  config = loadConfig({ srcDir: SRC_DIR, home: HOME, env: process.env }).config
} catch (e) {
  process.stderr.write(`sandbox: ${e.message}\n`)
  process.exit(1)
}
// The first thing written on a new machine: the output file and the cwd of
// the commands are here.
fs.mkdirSync(path.dirname(STATE), { recursive: true })
fs.mkdirSync(STATE, { recursive: true, mode: 0o700 })
const blocks = await collectCaCerts(config, {
  pathEnv: process.env.PATH,
  roots: writableRoots(config, HOME),
  home: HOME,
  cwd: STATE,
  env: process.env,
  // Once per line: each command skips the same PATH directories.
  log: onceLog((msg) => process.stderr.write(`sandbox: warning: ${msg}\n`)),
})
const tmp = `${out}.${process.pid}`
fs.writeFileSync(tmp, blocks.map((b) => `${b}\n`).join(''), { mode: 0o644, flag: 'wx' })
fs.renameSync(tmp, out)

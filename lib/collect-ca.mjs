// Collect the CA certificates of caCerts into one file for the launcher's
// upstream TLS (NODE_EXTRA_CA_CERTS) and the sandbox (srt adds the file of
// NODE_EXTRA_CA_CERTS to the sandbox's trust bundle).
// Run by start.sh before the launcher: NODE_EXTRA_CA_CERTS is read only at
// startup. Also checks the config early. Usage: collect-ca <output file>
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig, readHistory, writablePlaces } from './config.mjs'
import { SRC_DIR } from './src-dir.mjs'
import { escapeControls } from './term-filter.mjs'
import { collectCaCerts, onceLog } from './values.mjs'

const HOME = os.homedir()
const STATE = path.join(HOME, '.local/state/local-sandbox')
const out = process.argv[2]
if (!out || !path.isAbsolute(out)) {
  process.stderr.write('usage: collect-ca <absolute output file>\n')
  process.exit(2)
}

let config
let history
try {
  ;({ config, history } = loadConfig({ srcDir: SRC_DIR, home: HOME, env: process.env }))
} catch (e) {
  process.stderr.write(`${escapeControls(`sandbox: ${e.message}`)}\n`)
  process.exit(1)
}
// The first thing written on a new machine: the output file and the cwd of
// the commands are here.
fs.mkdirSync(path.dirname(STATE), { recursive: true })
fs.mkdirSync(STATE, { recursive: true, mode: 0o700 })
const blocks = await collectCaCerts(config, {
  pathEnv: process.env.PATH,
  // caCerts[].path is checked with the history read at start, and each
  // caCerts[].command with the history read again for its run.
  roots: writablePlaces(config, HOME, history),
  readHistory: () => readHistory(HOME),
  home: HOME,
  cwd: STATE,
  env: process.env,
  // Once per line: each command skips the same PATH directories.
  log: onceLog((msg) => process.stderr.write(`${escapeControls(`sandbox: warning: ${msg}`)}\n`)),
})
const tmp = `${out}.${process.pid}`
fs.writeFileSync(tmp, blocks.map((b) => `${b}\n`).join(''), { mode: 0o644, flag: 'wx' })
fs.renameSync(tmp, out)

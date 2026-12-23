// Collect the CA certificates of caCerts into one file for the launcher's
// upstream TLS (NODE_EXTRA_CA_CERTS) and the sandbox (srt's extraCaCertPaths).
// Run by start.sh before the launcher: Node reads NODE_EXTRA_CA_CERTS only at
// startup. Also checks the config early. Usage: collect-ca.mjs <output file>
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, writableRoots } from './config.mjs'
import { collectCaCerts } from './values.mjs'

const HOME = os.homedir()
const SRC_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const out = process.argv[2]
if (!out || !path.isAbsolute(out)) {
  process.stderr.write('usage: collect-ca.mjs <absolute output file>\n')
  process.exit(2)
}

let config
try {
  config = loadConfig({ srcDir: SRC_DIR, home: HOME, env: process.env }).config
} catch (e) {
  process.stderr.write(`sandbox: ${e.message}\n`)
  process.exit(1)
}
const blocks = await collectCaCerts(config, {
  pathEnv: process.env.PATH,
  roots: writableRoots(config, HOME),
  home: HOME,
  cwd: SRC_DIR,
  env: process.env,
  log: (msg) => process.stderr.write(`sandbox: warning: ${msg}\n`),
})
const tmp = `${out}.${process.pid}`
fs.writeFileSync(tmp, blocks.map((b) => `${b}\n`).join(''), { mode: 0o644, flag: 'wx' })
fs.renameSync(tmp, out)

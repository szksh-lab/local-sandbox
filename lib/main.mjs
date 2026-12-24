// The entry of the executable (libexec/local-sandbox), run by start.sh:
//   local-sandbox collect-ca <output file>
//   local-sandbox launcher --mode=<claude|exec> -- [args...]
// collect-ca runs in its own process before the launcher, because
// NODE_EXTRA_CA_CERTS is read only at startup.
import { escapeConsole } from './term-filter.mjs'

const [name] = process.argv.splice(2, 1)
if (name === 'collect-ca') {
  await import('./collect-ca.mjs')
} else if (name === 'launcher') {
  // Before srt is imported (see escapeConsole). Not in launcher.mjs: an import
  // there would come after the CommonJS modules under srt with Bun.
  escapeConsole(console)
  await import('./launcher.mjs')
} else {
  process.stderr.write('local-sandbox: run sclaude or sbx\n')
  process.exit(2)
}

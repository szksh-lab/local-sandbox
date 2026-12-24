// The Bun plugin of the tests of the order of escapeConsole and srt
// (console-order.test.mjs through console-order-hook.mjs, and
// console-order-compiled.test.mjs): it makes node-forge's lib/log.js first
// write a marker with an ESC through console.error, and end the process (42)
// before the rest of it, so the line tells whether console was replaced by then.
import fs from 'node:fs'

export const MARKER = 'console-order-check'
export const CODE = 42

export const consoleOrderPlugin = {
  name: 'console-order',
  setup(build) {
    build.onLoad({ filter: /node-forge[\\/]lib[\\/]log\.js$/ }, (args) => ({
      contents: `console.error('${MARKER}\\x1b[31m'); process.exit(${CODE});\n` + fs.readFileSync(args.path, 'utf8'),
      loader: 'js',
    }))
  },
}

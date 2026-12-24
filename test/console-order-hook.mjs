// The preload of console-order.test.mjs: its plugin makes node-forge's
// lib/log.js first write a marker with an ESC through console.error, and end
// the process (42) before the rest of it, so the line tells whether console
// was replaced by then.
import fs from 'node:fs'

Bun.plugin({
  name: 'console-order',
  setup(build) {
    build.onLoad({ filter: /node-forge[\\/]lib[\\/]log\.js$/ }, (args) => ({
      contents: "console.error('console-order-check\\x1b[31m'); process.exit(42);\n" + fs.readFileSync(args.path, 'utf8'),
      loader: 'js',
    }))
  },
})

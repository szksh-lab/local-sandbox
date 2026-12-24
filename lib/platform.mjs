// What differs between macOS and Linux. The Linux side of the launcher is in
// linux-*.mjs, the macOS side in profile.mjs and reaper.mjs.
export const LINUX = process.platform === 'linux'

// The names terminals have.
export const TTY_PATH = LINUX ? /^\/dev\/pts\/[0-9]+$/ : /^\/dev\/ttys[0-9]+$/

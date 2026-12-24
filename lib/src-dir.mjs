// Where the files next to the launcher are (config.json, lib/, VERSION): the
// install directory of the executable, or the source tree (tests).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// scripts/build.sh defines LOCAL_SANDBOX_COMPILED. In the executable,
// import.meta.url is a path in its embedded file system.
export const COMPILED = typeof LOCAL_SANDBOX_COMPILED !== 'undefined'

export const SRC_DIR = path.dirname(path.dirname(COMPILED ? fs.realpathSync(process.execPath) : fileURLToPath(import.meta.url)))

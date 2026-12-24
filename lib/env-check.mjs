// config.json's env and claudeEnv name variables the launcher copies into the
// environment of the bash that runs srt's command outside the sandbox (and
// from there into the sandbox). Some names change how that bash runs, so
// they cannot be listed.

// Variables bash reads at startup or uses while running `bash -c`. Names
// starting with BASH (BASH_ENV, BASHOPTS, BASH_XTRACEFD, BASH_COMPAT...) are
// rejected by prefix.
const FORBIDDEN_NAMES = new Set(['ENV', 'SHELLOPTS', 'PS4', 'POSIXLY_CORRECT', 'CDPATH', 'GLOBIGNORE', 'IFS'])

// An ordinary variable name. Others, such as BASH_FUNC_env%% (an exported
// function, which replaces a command), are rejected.
const ORDINARY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

// Linux: the dynamic loader reads these in every program, bubblewrap included.
// (macOS ignores DYLD_* in the programs of the system.)
const isLoaderName = (n) => n.startsWith('LD_') || n === 'GLIBC_TUNABLES'

// The names in `names` that cannot be passed to the programs outside.
export function forbiddenEnvNames(names, platform = process.platform) {
  return names.filter((n) => !ORDINARY_NAME.test(n) || n.startsWith('BASH') || FORBIDDEN_NAMES.has(n) || (platform === 'linux' && isLoaderName(n)))
}


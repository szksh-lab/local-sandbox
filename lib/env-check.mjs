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

// The names in `names` that cannot be passed to the outer bash.
export function forbiddenEnvNames(names) {
  return names.filter((n) => !ORDINARY_NAME.test(n) || n.startsWith('BASH') || FORBIDDEN_NAMES.has(n))
}

// The error message for config's env and claudeEnv, or undefined if both are fine.
export function envConfigError(config) {
  const parts = []
  for (const key of ['env', 'claudeEnv']) {
    const bad = forbiddenEnvNames(config[key] ?? [])
    if (bad.length > 0) parts.push(`${key} cannot have ${bad.join(', ')}`)
  }
  if (parts.length === 0) return undefined
  return `config.json ${parts.join('; ')}: they change how bash runs outside the sandbox`
}

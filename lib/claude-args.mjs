import fs from 'node:fs'

// Claude Code's subcommands (`claude --help`, Commands): they take no
// --add-dir or --append-system-prompt.
const SUBCOMMANDS = new Set([
  'accept-program',
  'agents',
  'attach',
  'auth',
  'auto-mode',
  'doctor',
  'gateway',
  'import',
  'install',
  'kill',
  'logs',
  'mcp',
  'plugin',
  'plugins',
  'purge',
  'respawn',
  'rm',
  'setup-token',
  'stop',
  'ultrareview',
  'update',
  'upgrade',
])

export function systemPrompt(repos) {
  return [
    `You run in local-sandbox. Clone repositories and create git worktrees only under ${repos} (the environment variable SBX_REPOS),`,
    'in the layout <owner>/<repo>+worktrees/.bare (the hub) and <owner>/<repo>+worktrees/<branch> (worktrees).',
    `Where the git-worktree skill or other documents say ~/repos/src/github.com, use ${repos} instead.`,
    'wt creates worktrees there already.',
    'The repositories under ~/repos/src/github.com are read-only in the sandbox,',
    'except the Markdown files and task.yaml in the existing task directories of the tasks directory in config.json.',
    `Even if you were started in another directory, you can work in ${repos} (cd into it).`,
  ].join(' ')
}

// The arguments of claude in the sandbox: the user's, after the sandbox's
// repos dir and the guide to it (`promptFile`, written by the launcher). The
// guide is a file so that a --append-system-prompt of the user does not
// replace it. --add-dir takes several values, so another option follows it
// and the user's first argument (a prompt) is not taken as a directory.
export function claudeArgs(args, repos, promptFile) {
  if (args.length > 0 && SUBCOMMANDS.has(args[0])) return args
  return ['--add-dir', repos, '--append-system-prompt-file', promptFile, ...args]
}

// A deny rule meant for the outside Claude Code: it keeps it out of the
// directories the sandbox writes (~/.local/share/local-sandbox/ and
// /tmp/claude itself and below, not /tmp/claude-<uid>).
export function outsideOnlyDeny(rule) {
  return typeof rule === 'string' && (rule.includes('.local/share/local-sandbox') || /\/tmp\/claude(?:[/\s)*:"']|$)/.test(rule))
}

// The user's settings.json for the Claude Code in the sandbox, without the
// deny rules meant for outside. {} if there is none. Throws if it cannot be
// read as JSON: the sandbox would get the outside rules or lose the settings.
export function sandboxSettings(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return {}
    throw new Error(`cannot read ${file}: ${e.message}`)
  }
  let v
  try {
    v = JSON.parse(text)
  } catch (e) {
    throw new Error(`cannot parse ${file}: ${e.message}`)
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${file} is not a JSON object`)
  const deny = v.permissions?.deny
  if (Array.isArray(deny)) v.permissions.deny = deny.filter((r) => !outsideOnlyDeny(r))
  return v
}

// The URL of the Anthropic API that Claude Code uses: settings.json's env is
// taken over the environment (Claude Code applies the env of its settings to
// its environment; the order when both are set is not verified).
export function baseUrlOf(settings, env) {
  const v = settings?.env?.ANTHROPIC_BASE_URL
  return typeof v === 'string' && v !== '' ? v : env.ANTHROPIC_BASE_URL
}

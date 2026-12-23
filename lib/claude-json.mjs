// The .claude.json of the Claude Code in the sandbox, made from the user's
// ~/.claude.json and the sandbox's previous copy. Reading and writing the
// files is the launcher's.

// MCP server definitions may carry credentials (static headers, tokens in
// env). Drop them: the sandbox can read its .claude.json. `log` is told what
// is dropped (names only, never values).
const SECRET_ENV_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|API_?KEY|PRIVATE/i
export function sanitizeMcpServers(servers, log = () => {}) {
  if (!servers || typeof servers !== 'object') return {}
  const out = {}
  for (const [name, def] of Object.entries(servers)) {
    if (!def || typeof def !== 'object') continue
    const d = { ...def }
    for (const k of ['headers', 'headersHelper']) {
      if (k in d) {
        log('mcp server', name, ': dropped', k)
        delete d[k]
      }
    }
    if (d.env && typeof d.env === 'object') {
      const env = {}
      for (const [k, v] of Object.entries(d.env)) {
        if (SECRET_ENV_NAME.test(k)) log('mcp server', name, ': dropped env', k)
        else env[k] = v
      }
      d.env = env
    }
    out[name] = d
  }
  return out
}

// Only the chosen keys (`keys`, claudeJsonKeys in the config) of the user's
// ~/.claude.json (`src`). From the sandbox's previous copy (`prev`), keep
// only the trust the sandbox accepted (it affects only the Claude Code in the
// sandbox), so the dialog shows once per project (never under the sandbox's
// repos with trustSandboxRepos).
export function sandboxClaudeJson({ src, prev, keys, trustSandboxRepos, sandboxRepos, log = () => {} }) {
  const out = {}
  for (const k of keys) if (k in src) out[k] = src[k]
  if (out.mcpServers) out.mcpServers = sanitizeMcpServers(out.mcpServers, log)
  out.projects = {}
  for (const projects of [src.projects, prev.projects]) {
    if (!projects || typeof projects !== 'object') continue
    for (const [p, v] of Object.entries(projects)) {
      if (v?.hasTrustDialogAccepted === true) out.projects[p] = { hasTrustDialogAccepted: true }
    }
  }
  // trustSandboxRepos: trust the sandbox's repos, so that the --add-dir of
  // sclaude does not ask at every start. It changes nothing at the boundary
  // (their hooks, MCP servers and skills run in the sandbox), but Claude
  // Code passes the trust down: every repository cloned there opens without
  // the trust dialog (see README).
  // Kept from the previous copy when it was true: drop it when it is not.
  if (trustSandboxRepos === true) out.projects[sandboxRepos] = { hasTrustDialogAccepted: true }
  else delete out.projects[sandboxRepos]
  return out
}

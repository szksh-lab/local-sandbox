import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sandboxClaudeJson, sanitizeMcpServers } from '../lib/claude-json.mjs'

const repos = '/Users/u/.local/share/local-sandbox/repos/github.com'
const keys = ['mcpServers', 'theme', 'hasCompletedOnboarding']
const make = (src, prev = {}, trustSandboxRepos = false, log) =>
  sandboxClaudeJson({ src, prev, keys, trustSandboxRepos, sandboxRepos: repos, log })
const trusted = { hasTrustDialogAccepted: true }

test('copies only the chosen keys of the outside copy', () => {
  const out = make(
    { theme: 'dark', oauthAccount: { emailAddress: 'a@example.com' }, userID: 'x' },
    { hasCompletedOnboarding: true, theme: 'light' },
  )
  assert.deepEqual(out, { theme: 'dark', projects: {} })
})

test('copies the values of the chosen keys as they are', () => {
  const out = make({ theme: 'dark', hasCompletedOnboarding: false })
  assert.equal(out.theme, 'dark')
  assert.equal(out.hasCompletedOnboarding, false)
})

test('drops the credentials of MCP servers', () => {
  const lines = []
  const out = make(
    {
      mcpServers: {
        remote: { type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer h' }, headersHelper: '/bin/h' },
        local: {
          command: 'npx',
          args: ['-y', 'server'],
          env: { GITHUB_TOKEN: 't', client_secret: 's', DB_PASSWORD: 'p', MY_API_KEY: 'k', APIKEY: 'k2', AUTH_X: 'a', PRIVATE_X: 'v', CREDENTIALS: 'c', PASSWD: 'w', LOG_LEVEL: 'debug' },
        },
      },
    },
    {},
    false,
    (...args) => lines.push(args.join(' ')),
  )
  assert.deepEqual(out.mcpServers, {
    remote: { type: 'http', url: 'https://mcp.example.com' },
    local: { command: 'npx', args: ['-y', 'server'], env: { LOG_LEVEL: 'debug' } },
  })
  assert.ok(lines.includes('mcp server remote : dropped headers'))
  assert.ok(lines.includes('mcp server remote : dropped headersHelper'))
  assert.ok(lines.includes('mcp server local : dropped env GITHUB_TOKEN'))
  // Names only: no header names or values.
  for (const secret of ['Bearer h', 'Authorization', '/bin/h', 'debug']) {
    assert.ok(!lines.some((l) => l.includes(secret)), secret)
  }
  assert.equal(lines.length, 11)
})

test('the credentials are dropped without a log function too', () => {
  assert.deepEqual(sanitizeMcpServers({ a: { headers: { X: '1' }, env: { TOKEN: 't' } } }), { a: { env: {} } })
})

test('MCP server definitions that are not objects', () => {
  assert.deepEqual(make({ mcpServers: { a: 'x', b: null, c: 1, d: { command: 'c' } } }).mcpServers, { d: { command: 'c' } })
  // An env that is not an object is kept.
  assert.deepEqual(make({ mcpServers: { a: { command: 'c', env: 'TOKEN=x' } } }).mcpServers, { a: { command: 'c', env: 'TOKEN=x' } })
  // mcpServers itself: falsy values are copied, other non-objects become {}.
  for (const v of [null, false, 0, '']) assert.equal(make({ mcpServers: v }).mcpServers, v)
  for (const v of ['x', 1, true]) assert.deepEqual(make({ mcpServers: v }).mcpServers, {})
})

test('does not change the given objects', () => {
  const src = {
    mcpServers: { a: { headers: { X: '1' }, env: { TOKEN: 't', A: 'b' } } },
    projects: { '/p': { hasTrustDialogAccepted: true, allowedTools: [] }, [repos]: trusted },
  }
  const prev = { projects: { '/q': { hasTrustDialogAccepted: true, x: 1 } } }
  const srcCopy = structuredClone(src)
  const prevCopy = structuredClone(prev)
  make(src, prev)
  make(src, prev, true)
  assert.deepEqual(src, srcCopy)
  assert.deepEqual(prev, prevCopy)
})

test('keeps only the accepted trust of both copies', () => {
  const out = make(
    {
      projects: {
        '/a': { hasTrustDialogAccepted: true, allowedTools: ['Bash'], mcpServers: { x: { headers: { A: 'b' } } } },
        '/b': { hasTrustDialogAccepted: false },
        '/c': { hasTrustDialogAccepted: 'true' },
        '/d': { allowedTools: [] },
        '/e': null,
      },
    },
    { projects: { '/f': { hasTrustDialogAccepted: true, history: ['x'] }, '/g': { hasTrustDialogAccepted: 1 } } },
  )
  assert.deepEqual(out.projects, { '/a': trusted, '/f': trusted })
})

test('projects is written even when neither copy has it', () => {
  assert.deepEqual(make({}).projects, {})
  assert.deepEqual(make({ projects: 'x' }, { projects: null }).projects, {})
  // A chosen key "projects" is replaced too.
  const out = sandboxClaudeJson({ src: { projects: { '/a': { x: 1 } } }, prev: {}, keys: ['projects'], sandboxRepos: repos })
  assert.deepEqual(out.projects, {})
})

test('trustSandboxRepos true trusts the sandbox repos', () => {
  assert.deepEqual(make({}, {}, true).projects, { [repos]: trusted })
})

test('trustSandboxRepos other than true drops the trust of the sandbox repos only', () => {
  const below = `${repos}/o/r`
  const src = { projects: { [repos]: trusted, '/a': trusted } }
  const prev = { projects: { [repos]: trusted, [below]: trusted } }
  for (const v of [false, undefined, 'true', 1]) {
    assert.deepEqual(make(src, prev, v).projects, { '/a': trusted, [below]: trusted }, String(v))
  }
  assert.deepEqual(make(src, prev, true).projects, { [repos]: trusted, '/a': trusted, [below]: trusted })
})

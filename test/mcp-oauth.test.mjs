import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { targetsOverlap } from '../lib/config.mjs'
import {
  McpOAuth,
  startProblems,
  withoutTargetTokens,
  asMetadataUrls,
  bearerParams,
  checkedAsMetadata,
  checkedResource,
  mcpTarget,
  prmUrls,
  refreshAt,
  tokenFields,
} from '../lib/mcp-oauth.mjs'

const MCP = 'https://mcp.example.com/mcp/slack'
const ISSUER = 'https://mcp.example.com'

function tmpDir() {
  return path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-mcp-oauth-'))), 'store')
}

// A fake MCP server and authorization server behind a fake fetch.
function fakeServers(opts = {}) {
  const state = { registrations: 0, tokenRequests: [], refreshes: 0, issued: 0, refreshError: undefined, ...opts.state }
  const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
  const asMeta = {
    issuer: opts.issuer ?? ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: opts.tokenEndpoint ?? `${ISSUER}/token`,
    registration_endpoint: `${ISSUER}/register`,
    code_challenge_methods_supported: ['S256'],
  }
  const fetch = async (url, init = {}) => {
    const u = new URL(url)
    const method = init.method ?? 'GET'
    if (u.href === MCP && method === 'GET') {
      return new Response('', {
        status: 401,
        headers: { 'WWW-Authenticate': `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource", scope="mcp:read mcp:write"` },
      })
    }
    if (u.pathname === '/.well-known/oauth-protected-resource') {
      return json(200, { resource: opts.resource ?? ISSUER, authorization_servers: [ISSUER] })
    }
    if (u.pathname === '/.well-known/oauth-authorization-server') return json(200, asMeta)
    if (u.pathname === '/register' && method === 'POST') {
      state.registrations++
      state.lastRegistration = JSON.parse(init.body)
      return json(201, { client_id: `client-${state.registrations}` })
    }
    if (u.pathname === '/token' && method === 'POST') {
      const p = new URLSearchParams(init.body.toString())
      state.tokenRequests.push(Object.fromEntries(p))
      if (p.get('grant_type') === 'refresh_token') {
        state.refreshes++
        if (state.refreshStatus) return new Response('', { status: state.refreshStatus })
        if (state.refreshError) return json(state.refreshErrorStatus ?? 400, { error: state.refreshError })
      } else if (p.get('code') !== 'the-code') {
        return json(400, { error: 'invalid_grant' })
      }
      state.issued++
      return json(200, { access_token: `at-${state.issued}`, token_type: 'Bearer', expires_in: opts.expiresIn ?? 3600, refresh_token: `rt-${state.issued}` })
    }
    return new Response('not found', { status: 404 })
  }
  // The browser: follow the authorization URL to the redirect.
  const open = async (authUrl) => {
    state.opened = (state.opened ?? 0) + 1
    const a = new URL(authUrl)
    state.lastAuthorize = Object.fromEntries(a.searchParams)
    const r = new URL(a.searchParams.get('redirect_uri'))
    r.searchParams.set('state', a.searchParams.get('state'))
    r.searchParams.set('code', opts.code ?? 'the-code')
    setTimeout(() => globalThis.fetch(r).catch(() => {}), 10)
    return true
  }
  return { state, fetch, open }
}

function client(servers, extra = {}) {
  const t = mcpTarget(MCP)
  const o = new McpOAuth({ targets: [t], dir: tmpDir(), fetch: servers.fetch, open: servers.open, startOf: async () => 'start', ...extra })
  return { o, t }
}

test('bearerParams reads quoted and token values', () => {
  assert.deepEqual(bearerParams('Bearer resource_metadata="https://x/y", scope="a b", error=invalid_token'), {
    resource_metadata: 'https://x/y',
    scope: 'a b',
    error: 'invalid_token',
  })
  assert.deepEqual(bearerParams('Basic realm="x"'), {})
})

test('the well-known URLs are path-inserted first', () => {
  assert.deepEqual(prmUrls('https://a.example/mcp/x/'), ['https://a.example/.well-known/oauth-protected-resource/mcp/x', 'https://a.example/.well-known/oauth-protected-resource'])
  assert.deepEqual(asMetadataUrls('https://a.example/'), ['https://a.example/.well-known/oauth-authorization-server', 'https://a.example/.well-known/openid-configuration'])
  assert.deepEqual(asMetadataUrls('https://a.example/t1'), [
    'https://a.example/.well-known/oauth-authorization-server/t1',
    'https://a.example/.well-known/openid-configuration/t1',
    'https://a.example/t1/.well-known/openid-configuration',
  ])
})

test('the resource must cover the configured URL', () => {
  assert.equal(checkedResource({ resource: 'https://a.example' }, 'https://a.example/mcp/x'), 'https://a.example')
  assert.equal(checkedResource({ resource: 'https://a.example/mcp/x' }, 'https://a.example/mcp/x'), 'https://a.example/mcp/x')
  assert.throws(() => checkedResource({ resource: 'https://a.example/mcp/y' }, 'https://a.example/mcp/x'), /does not cover/)
  assert.throws(() => checkedResource({ resource: 'https://b.example' }, 'https://a.example/mcp/x'), /does not cover/)
  assert.throws(() => checkedResource({ resource: 'http://a.example' }, 'https://a.example/mcp/x'), /not https/)
  assert.throws(() => checkedResource({}, 'https://a.example/mcp/x'), /no resource/)
})

test('the authorization server metadata is checked', () => {
  const ok = { issuer: 'https://a.example', authorization_endpoint: 'https://a.example/a', token_endpoint: 'https://a.example/t', registration_endpoint: 'https://a.example/r' }
  assert.equal(checkedAsMetadata(ok, 'https://a.example/').tokenEndpoint, 'https://a.example/t')
  assert.throws(() => checkedAsMetadata({ ...ok, issuer: 'https://b.example' }, 'https://a.example'), /issuer/)
  assert.throws(() => checkedAsMetadata({ ...ok, token_endpoint: 'http://a.example/t' }, 'https://a.example'), /not https/)
  assert.throws(() => checkedAsMetadata({ ...ok, authorization_endpoint: 'file:///etc/passwd' }, 'https://a.example'), /not https/)
  assert.throws(() => checkedAsMetadata({ ...ok, registration_endpoint: undefined }, 'https://a.example'), /dynamic client registration/)
  assert.throws(() => checkedAsMetadata({ ...ok, code_challenge_methods_supported: ['plain'] }, 'https://a.example'), /S256/)
})

test('tokens are refreshed at the later of 10 minutes before the expiry and half the lifetime', () => {
  assert.equal(refreshAt({ obtainedAt: 0, expiresAt: 3600_000 }), 3000_000)
  assert.equal(refreshAt({ obtainedAt: 0, expiresAt: 600_000 }), 300_000)
  assert.equal(refreshAt({ obtainedAt: 0 }), Infinity)
  assert.deepEqual(tokenFields({ access_token: 'a', expires_in: 60, refresh_token: 'r' }, 1000), { accessToken: 'a', obtainedAt: 1000, expiresAt: 61_000, refreshToken: 'r' })
  assert.throws(() => tokenFields({ access_token: 'a', token_type: 'mac' }, 0), /not supported/)
  assert.throws(() => tokenFields({}, 0), /no access_token/)
})

test('the first request authenticates outside, and the token is kept where only the launcher reads it', async () => {
  const servers = fakeServers()
  const notes = []
  const { o, t } = client(servers, { notify: (m) => notes.push(m) })
  await o.init()
  const r = await o.accessToken(t)
  assert.deepEqual(r, { token: 'at-1' })
  assert.equal(servers.state.registrations, 1)
  assert.match(servers.state.lastRegistration.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  assert.equal(servers.state.lastRegistration.token_endpoint_auth_method, 'none')
  // PKCE, the resource of the metadata, and the scope of the challenge.
  assert.equal(servers.state.lastAuthorize.code_challenge_method, 'S256')
  assert.equal(servers.state.lastAuthorize.resource, ISSUER)
  assert.equal(servers.state.lastAuthorize.scope, 'mcp:read mcp:write')
  assert.equal(servers.state.tokenRequests[0].resource, ISSUER)
  assert.ok(servers.state.tokenRequests[0].code_verifier)
  assert.ok(notes.some((n) => n.includes('authenticate') && n.includes(MCP)))
  const file = path.join(o.dir, `${t.hash}.json`)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(o.dir).mode & 0o777, 0o700)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refreshToken, 'rt-1')
  // No temporary file is left, and the lock is released.
  assert.deepEqual(fs.readdirSync(path.join(o.dir, '.tmp')), [])
  assert.equal(fs.existsSync(path.join(o.dir, `${t.hash}.lock`)), false)
  // The next request uses the stored token.
  assert.deepEqual(await o.accessToken(t), { token: 'at-1' })
  assert.equal(servers.state.opened, 1)
})

test('another launcher uses the stored token without authenticating', async () => {
  const servers = fakeServers()
  const { o, t } = client(servers)
  await o.init()
  await o.accessToken(t)
  const other = new McpOAuth({ targets: [t], dir: o.dir, fetch: servers.fetch, open: servers.open, startOf: async () => 'start' })
  await other.init()
  assert.deepEqual(await other.accessToken(t), { token: 'at-1' })
  assert.equal(servers.state.opened, 1)
})

test('concurrent requests share one authentication', async () => {
  const servers = fakeServers()
  const { o, t } = client(servers)
  await o.init()
  const rs = await Promise.all([o.accessToken(t), o.accessToken(t), o.accessToken(t)])
  assert.deepEqual(rs, [{ token: 'at-1' }, { token: 'at-1' }, { token: 'at-1' }])
  assert.equal(servers.state.opened, 1)
})

test('a token near its expiry is refreshed in the background, and the request is not held', async () => {
  let now = 1_000_000
  const servers = fakeServers()
  const { o, t } = client(servers, { now: () => now })
  await o.init()
  await o.accessToken(t)
  now += 51 * 60_000 // past 10 minutes before the expiry
  assert.deepEqual(await o.accessToken(t), { token: 'at-1' })
  await o.refreshing.get(t.hash)
  assert.equal(servers.state.refreshes, 1)
  assert.equal(servers.state.tokenRequests.at(-1).refresh_token, 'rt-1')
  assert.equal(servers.state.tokenRequests.at(-1).resource, ISSUER)
  assert.deepEqual(await o.accessToken(t), { token: 'at-2' })
})

test('a rejected refresh token is removed, and the old token is used until it expires', async () => {
  let now = 1_000_000
  const servers = fakeServers()
  const { o, t } = client(servers, { now: () => now })
  await o.init()
  await o.accessToken(t)
  servers.state.refreshError = 'invalid_grant'
  now += 51 * 60_000
  assert.deepEqual(await o.accessToken(t), { token: 'at-1' })
  await o.refreshing.get(t.hash)
  const s = JSON.parse(fs.readFileSync(path.join(o.dir, `${t.hash}.json`), 'utf8'))
  assert.equal(s.refreshToken, undefined)
  assert.equal(s.accessToken, 'at-1')
  assert.deepEqual(await o.accessToken(t), { token: 'at-1' })
  assert.equal(servers.state.opened, 1)
  // After the expiry, a new authentication.
  now += 10 * 60_000
  assert.deepEqual(await o.accessToken(t), { token: 'at-2' })
  assert.equal(servers.state.opened, 2)
})

test('a refresh that fails on the network keeps the old token and waits a minute', async () => {
  let now = 1_000_000
  const servers = fakeServers()
  const { o, t } = client(servers, { now: () => now })
  await o.init()
  await o.accessToken(t)
  servers.state.refreshError = 'temporarily_unavailable'
  servers.state.refreshErrorStatus = 503
  now += 51 * 60_000
  await o.accessToken(t)
  await o.refreshing.get(t.hash)
  await o.accessToken(t)
  assert.equal(o.refreshing.has(t.hash), false)
  assert.equal(servers.state.refreshes, 1)
  now += 61_000
  await o.accessToken(t)
  await o.refreshing.get(t.hash)
  assert.equal(servers.state.refreshes, 2)
})

test('a 401 marks only the token sent, and the next request refreshes', async () => {
  const servers = fakeServers()
  const { o, t } = client(servers)
  await o.init()
  await o.accessToken(t)
  o.markRevoked(t, 'some-older-token')
  assert.deepEqual(await o.accessToken(t), { token: 'at-1' })
  o.markRevoked(t, 'at-1')
  assert.deepEqual(await o.accessToken(t), { token: 'at-2' })
  assert.equal(servers.state.refreshes, 1)
  assert.equal(fs.readdirSync(o.dir).some((n) => n.includes('.revoked-')), false)
})

test('a failed authentication is not retried for 30 seconds', async () => {
  let now = 1_000_000
  const servers = fakeServers({ code: 'wrong' })
  const { o, t } = client(servers, { now: () => now })
  await o.init()
  const r = await o.accessToken(t)
  assert.match(r.error, /authentication of .* failed/)
  const again = await o.accessToken(t)
  assert.match(again.error, /in 30 seconds/)
  assert.equal(servers.state.opened, 1)
  now += 31_000
  await o.accessToken(t)
  assert.equal(servers.state.opened, 2)
})

test('an endpoint the sandbox could write to fails the authentication', async () => {
  const servers = fakeServers()
  const { o, t } = client(servers, { endpointProblem: (u) => (new URL(u).pathname === '/token' ? 'is on a host in writeAllow' : undefined) })
  await o.init()
  const r = await o.accessToken(t)
  assert.match(r.error, /\/token is on a host in writeAllow/)
  assert.equal(servers.state.registrations, 0)
})

test('a resource that does not cover the URL fails the authentication', async () => {
  const servers = fakeServers({ resource: 'https://mcp.example.com/other' })
  const { o, t } = client(servers)
  await o.init()
  assert.match((await o.accessToken(t)).error, /does not cover/)
})

test('writes to the token and registration endpoints are found', async () => {
  const servers = fakeServers()
  const { o, t } = client(servers)
  await o.init()
  assert.equal(o.authEndpointWrite('mcp.example.com', '/token'), false) // nothing stored yet
  await o.accessToken(t)
  assert.equal(o.authEndpointWrite('mcp.example.com', '/token'), true)
  assert.equal(o.authEndpointWrite('mcp.example.com', '/TOKEN/'), true)
  assert.equal(o.authEndpointWrite('mcp.example.com', '/register'), true)
  assert.equal(o.authEndpointWrite('mcp.example.com', '/mcp/slack'), false)
  assert.equal(o.authEndpointWrite('mcp.example.com', '/mcp/slack/..%2F..%2Ftoken'), true)
  assert.equal(o.authEndpointWrite('mcp.example.com', '/mcp//token'), true)
  assert.equal(o.authEndpointWrite('other.example.com', '/token'), false)
})

test('the lock of an ended launcher is reclaimed; a live one is not', async () => {
  const servers = fakeServers()
  const { o, t } = client(servers)
  await o.init()
  const lock = path.join(o.dir, `${t.hash}.lock`)
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 12345, start: 'x', id: 'dead' }))
  assert.deepEqual(await o.accessToken(t), { token: 'at-1' })
  assert.equal(fs.existsSync(lock), false)

  // A live launcher (this process, with the same start time) keeps its lock.
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, start: 'start', id: 'live' }))
  assert.equal(await o.staleId(lock), false)
  // The same pid with another start time (reused after a restart) is stale.
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, start: 'before reboot', id: 'old' }))
  assert.equal(await o.staleId(lock), 'old')
  fs.rmSync(lock, { recursive: true })
})

test('reclaiming leaves a lock that was replaced meanwhile', async () => {
  const servers = fakeServers()
  const { o, t } = client(servers)
  await o.init()
  const lock = path.join(o.dir, `${t.hash}.lock`)
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, start: 'start', id: 'new-owner' }))
  await o.reclaim(lock, 'judged-stale')
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).id, 'new-owner')
})

test('a store is not written without holding the lock', async () => {
  const servers = fakeServers()
  const { o, t } = client(servers)
  await o.init()
  const lock = await o.acquire(t, Date.now() + 1000)
  fs.writeFileSync(path.join(lock.dir, 'owner.json'), JSON.stringify({ pid: process.pid, id: 'someone-else' }))
  await assert.rejects(o.write(t, lock, { accessToken: 'x' }), /lost the lock/)
  assert.equal(fs.existsSync(path.join(o.dir, `${t.hash}.json`)), false)
})

test('requests to other URLs are not targets', () => {
  const t = mcpTarget(MCP)
  const o = new McpOAuth({ targets: [t], dir: tmpDir() })
  assert.equal(o.target('mcp.example.com', '/mcp/slack'), t)
  assert.equal(o.target('mcp.example.com', '/mcp/slack/x'), t)
  assert.equal(o.target('mcp.example.com', '/mcp/slackx'), undefined)
  assert.equal(o.target('mcp.example.com', '/token'), undefined)
})

test('a refresh refused with a 4xx without a body removes the refresh token', async () => {
  let now = 1_000_000
  const servers = fakeServers()
  const { o, t } = client(servers, { now: () => now })
  await o.init()
  await o.accessToken(t)
  servers.state.refreshStatus = 401
  now += 61 * 60_000 // expired: the request waits for the refresh, then authenticates
  assert.deepEqual(await o.accessToken(t), { token: 'at-2' })
  assert.equal(servers.state.opened, 2)
})

test('a refresh to an endpoint the sandbox could write to is refused, and the refresh token is removed', async () => {
  let now = 1_000_000
  let problem = false
  const servers = fakeServers()
  const { o, t } = client(servers, { now: () => now, endpointProblem: (u) => (problem && new URL(u).pathname === '/token' ? 'is on a host in writeAllow' : undefined) })
  await o.init()
  await o.accessToken(t)
  problem = true
  now += 61 * 60_000
  const r = await o.accessToken(t)
  assert.match(r.error, /is on a host in writeAllow/)
  assert.equal(servers.state.refreshes, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(o.dir, `${t.hash}.json`), 'utf8')).refreshToken, undefined)
})

test('the store can be removed while the launcher runs', async () => {
  const servers = fakeServers()
  const { o, t } = client(servers)
  await o.init()
  await o.accessToken(t)
  fs.rmSync(o.dir, { recursive: true })
  assert.deepEqual(await o.accessToken(t), { token: 'at-2' })
  assert.equal(servers.state.opened, 2)
})

test('a malformed request to the callback port does not stop the launcher', async () => {
  const o = new McpOAuth({ targets: [], dir: tmpDir() })
  const ac = new AbortController()
  const cb = await o.callbackServer('s', ac.signal)
  const net = await import('node:net')
  const reply = await new Promise((resolve) => {
    const c = net.connect(cb.port, '127.0.0.1', () => c.end('GET //[ HTTP/1.1\r\nHost: x\r\n\r\n'))
    let d = ''
    c.on('data', (b) => (d += b))
    c.on('close', () => resolve(d))
  })
  assert.match(reply, /^HTTP\/1\.1 400/)
  ac.abort()
  await cb.code.catch(() => {})
})

test('mcpOAuth on a host in writeAllow, or overlapping inject, stops sclaude', () => {
  const t = mcpTarget('https://mcp.example.com/mcp/slack')
  const base = { targets: [t], injects: [], writeAllow: [], overlaps: targetsOverlap }
  assert.deepEqual(startProblems(base), [])
  assert.match(startProblems({ ...base, writeAllow: [{ host: 'MCP.example.com.', path: '/other' }] })[0], /also in writeAllow/)
  assert.deepEqual(startProblems({ ...base, writeAllow: [{ host: 'other.example.com', path: '/' }] }), [])
  assert.match(startProblems({ ...base, injects: [{ index: 2, host: 'mcp.example.com', basePath: '/' }] })[0], /overlaps inject\[2\]/)
  assert.deepEqual(startProblems({ ...base, injects: [{ index: 2, host: 'mcp.example.com', basePath: '/api' }] }), [])
})

test('the tokens the sandbox got before for the targets are removed', () => {
  const t = mcpTarget('https://mcp.example.com/mcp/slack')
  const o = new McpOAuth({ targets: [t], dir: tmpDir() })
  const isTarget = (h, p) => o.target(h, p) !== undefined
  const cred = {
    claudeAiOauth: { x: 1 },
    mcpOAuth: {
      'slack|1': { serverUrl: 'https://MCP.example.com./mcp/slack' },
      'slack-sub|2': { serverUrl: 'https://mcp.example.com/mcp/slack/sub' },
      'aws|3': { serverUrl: 'https://mcp.example.com/mcp/aws' },
      'other|4': { serverUrl: 'https://other.example.com/mcp/slack' },
      'no-url|5': {},
      'broken|6': null,
    },
  }
  const { removed } = withoutTargetTokens(cred, isTarget)
  assert.equal(removed, 2)
  assert.deepEqual(Object.keys(cred.mcpOAuth), ['aws|3', 'other|4', 'no-url|5', 'broken|6'])
  assert.deepEqual(cred.claudeAiOauth, { x: 1 })
  assert.equal(withoutTargetTokens({}, isTarget).removed, 0)
  assert.equal(withoutTargetTokens({ mcpOAuth: null }, isTarget).removed, 0)
})

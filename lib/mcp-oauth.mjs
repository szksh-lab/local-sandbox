// mcpOAuth: the launcher's own OAuth client for HTTP MCP servers. It
// authenticates outside the sandbox (MCP Authorization: Protected Resource
// Metadata, dynamic client registration, PKCE), keeps the tokens where the
// sandbox cannot read them, refreshes them, and gives the proxy the access
// token to add. Shared by every launcher running at once.
//
// Never log tokens, codes, client secrets or HTTP bodies.
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

export const REQUEST_WAIT_MS = 2 * 60_000
export const AUTH_TIMEOUT_MS = 5 * 60_000
export const AUTH_RETRY_MS = 30_000
export const REFRESH_RETRY_MS = 60_000
export const FETCH_TIMEOUT_MS = 30_000
const REFRESH_BEFORE_MS = 10 * 60_000
const LOCK_FRESH_MS = 10_000
const LOCK_POLL_MS = 200

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')
const b64url = (buf) => buf.toString('base64url')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Under `prefix` at a path-segment boundary.
export function underPath(p, prefix) {
  if (prefix === '/' || prefix === '') return true
  const pre = prefix.replace(/\/+$/, '')
  return p === pre || p.startsWith(`${pre}/`)
}

// A path for comparing endpoints: lower case, without trailing slashes.
export function normalizePath(p) {
  return p.toLowerCase().replace(/\/+$/, '') || '/'
}

// The target of an mcpOAuth url: { url, host, basePath, hash }.
export function mcpTarget(url) {
  const u = new URL(url)
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  return { url, host, basePath: u.pathname.replace(/\/+$/, '') || '/', hash: sha256(url).slice(0, 32) }
}

// The parameters of a WWW-Authenticate Bearer challenge (only quoted or token values).
export function bearerParams(header) {
  const out = {}
  if (!header) return out
  const m = /^\s*bearer\b(.*)$/i.exec(header)
  if (!m) return out
  const re = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g
  let p
  while ((p = re.exec(m[1])) !== null) out[p[1].toLowerCase()] = p[2] !== undefined ? p[2].replace(/\\(.)/g, '$1') : p[3]
  return out
}

function httpsUrl(s, what) {
  let u
  try {
    u = new URL(s)
  } catch {
    throw new Error(`${what} is not a URL`)
  }
  if (u.protocol !== 'https:') throw new Error(`${what} is not https`)
  return u
}

// The well-known URLs of the Protected Resource Metadata of a resource URL.
export function prmUrls(url) {
  const u = new URL(url)
  const p = u.pathname.replace(/\/+$/, '')
  const urls = []
  if (p) urls.push(`${u.origin}/.well-known/oauth-protected-resource${p}`)
  urls.push(`${u.origin}/.well-known/oauth-protected-resource`)
  return urls
}

// The well-known URLs of the metadata of an authorization server (RFC 8414,
// and OpenID Connect Discovery), path-inserted first when the issuer has a path.
export function asMetadataUrls(issuer) {
  const u = new URL(issuer)
  const p = u.pathname.replace(/\/+$/, '')
  if (!p) return [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`]
  return [
    `${u.origin}/.well-known/oauth-authorization-server${p}`,
    `${u.origin}/.well-known/openid-configuration${p}`,
    `${u.origin}${p}/.well-known/openid-configuration`,
  ]
}

const sameIssuer = (a, b) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

// Check the Protected Resource Metadata against the configured URL: the same
// origin, the URL under its resource. Returns the resource.
export function checkedResource(prm, url) {
  if (!prm || typeof prm.resource !== 'string') throw new Error('the protected resource metadata has no resource')
  const r = httpsUrl(prm.resource, 'the resource of the protected resource metadata')
  const u = new URL(url)
  if (r.origin !== u.origin || !underPath(u.pathname, r.pathname)) {
    throw new Error(`the resource of the protected resource metadata (${prm.resource}) does not cover ${url}`)
  }
  return prm.resource
}

// Check the metadata of an authorization server (RFC 8414). Returns the endpoints.
export function checkedAsMetadata(meta, issuer) {
  if (!meta || typeof meta !== 'object') throw new Error('the authorization server metadata is not an object')
  if (typeof meta.issuer !== 'string' || !sameIssuer(meta.issuer, issuer)) {
    throw new Error(`the issuer of the authorization server metadata does not match ${issuer}`)
  }
  for (const k of ['authorization_endpoint', 'token_endpoint']) {
    if (typeof meta[k] !== 'string') throw new Error(`the authorization server has no ${k}`)
    httpsUrl(meta[k], k)
  }
  if (typeof meta.registration_endpoint !== 'string') {
    throw new Error('the authorization server does not support dynamic client registration')
  }
  httpsUrl(meta.registration_endpoint, 'registration_endpoint')
  const methods = meta.code_challenge_methods_supported
  if (Array.isArray(methods) && !methods.includes('S256')) throw new Error('the authorization server does not support PKCE S256')
  return {
    authorizationEndpoint: meta.authorization_endpoint,
    tokenEndpoint: meta.token_endpoint,
    registrationEndpoint: meta.registration_endpoint,
  }
}

// A token endpoint response as what is stored.
export function tokenFields(body, now) {
  if (!body || typeof body.access_token !== 'string' || body.access_token === '') {
    throw new Error('the token response has no access_token')
  }
  if (typeof body.token_type === 'string' && body.token_type.toLowerCase() !== 'bearer') {
    throw new Error(`the token type ${body.token_type} is not supported`)
  }
  const expiresIn = Number(body.expires_in)
  const out = { accessToken: body.access_token, obtainedAt: now }
  if (Number.isFinite(expiresIn) && expiresIn > 0) out.expiresAt = now + expiresIn * 1000
  if (typeof body.refresh_token === 'string' && body.refresh_token !== '') out.refreshToken = body.refresh_token
  return out
}

// When to refresh: 10 minutes before the expiry, or half the lifetime, whichever is later.
export function refreshAt(s) {
  if (!s.expiresAt) return Infinity
  const half = (s.obtainedAt ?? s.expiresAt) + (s.expiresAt - (s.obtainedAt ?? s.expiresAt)) / 2
  return Math.max(s.expiresAt - REFRESH_BEFORE_MS, half)
}

class OAuthError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

function processStart(pid) {
  return new Promise((resolve) => {
    // TZ and the locale change how ps prints the time: fix them, so that every
    // launcher prints the same start time of a process.
    execFile('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', TZ: 'UTC', LC_ALL: 'C' } }, (err, stdout) => {
      resolve(err ? undefined : stdout.trim() || undefined)
    })
  })
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

function openInBrowser(url) {
  return new Promise((resolve) => {
    execFile('/usr/bin/open', [url], (err) => resolve(!err))
  })
}

export class McpOAuth {
  // targets: from mcpTarget. dir: the store, not readable from the sandbox.
  // endpointProblem(url): why the sandbox could reach an endpoint (or undefined).
  constructor({ targets, dir, log = () => {}, notify = () => {}, endpointProblem = () => undefined, fetch = globalThis.fetch, open = openInBrowser, now = Date.now, startOf = processStart }) {
    this.targets = targets
    this.dir = dir
    this.tmp = path.join(dir, '.tmp')
    this.log = log
    this.notify = notify
    this.endpointProblem = endpointProblem
    this.fetch = fetch
    this.open = open
    this.now = now
    this.startOf = startOf
    this.cache = new Map() // hash -> { key, store }
    this.inflight = new Map() // hash -> Promise of { token } | { error }
    this.refreshing = new Map() // hash -> Promise
    this.refreshFailedAt = new Map()
    this.lastRefreshError = new Map()
    this.lockId = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`
  }

  async init() {
    this.ensureDirs()
    fs.chmodSync(this.dir, 0o700)
    this.ownStart = await this.startOf(process.pid)
  }

  // Again before every write: the user may remove the store to log out.
  ensureDirs() {
    fs.mkdirSync(this.tmp, { recursive: true, mode: 0o700 })
  }

  target(host, rawPath) {
    return this.targets.find((t) => t.host === host && underPath(rawPath, t.basePath))
  }

  // ---------- store ----------

  file(t, suffix = '.json') {
    return path.join(this.dir, `${t.hash}${suffix}`)
  }

  read(t) {
    const f = this.file(t)
    let st
    try {
      st = fs.statSync(f)
    } catch {
      this.cache.delete(t.hash)
      return undefined
    }
    const key = `${st.ino}:${st.mtimeMs}:${st.size}`
    const c = this.cache.get(t.hash)
    if (c?.key === key) return c.store
    try {
      const store = JSON.parse(fs.readFileSync(f, 'utf8'))
      this.cache.set(t.hash, { key, store })
      return store
    } catch (e) {
      this.log('mcp-oauth: cannot read the store of', t.url, '-', e.message)
      return undefined
    }
  }

  // Every store, for the endpoints the sandbox must not write to.
  stores() {
    return this.targets.map((t) => this.read(t)).filter(Boolean)
  }

  async write(t, lock, store) {
    await this.checkLock(t, lock)
    this.ensureDirs()
    const tmp = path.join(this.tmp, `${t.hash}-${crypto.randomBytes(8).toString('hex')}`)
    fs.writeFileSync(tmp, JSON.stringify({ url: t.url, ...store }), { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, this.file(t))
  }

  clearRevoked(t) {
    for (const name of fs.readdirSync(this.dir)) {
      if (name.startsWith(`${t.hash}.revoked-`)) fs.rmSync(path.join(this.dir, name), { force: true })
    }
  }

  isRevoked(t, token) {
    return fs.existsSync(this.file(t, `.revoked-${sha256(token)}`))
  }

  // The upstream answered 401 to `token`. Marked only for that token, so a
  // token refreshed meanwhile is kept.
  markRevoked(t, token) {
    try {
      this.ensureDirs()
      fs.writeFileSync(this.file(t, `.revoked-${sha256(token)}`), '', { mode: 0o600 })
      this.log('mcp-oauth: the server refused the token of', t.url)
    } catch (e) {
      this.log('mcp-oauth: cannot mark the token of', t.url, '-', e.message)
    }
  }

  authFailedRecently(t) {
    try {
      return this.now() - fs.statSync(this.file(t, '.authfail')).mtimeMs < AUTH_RETRY_MS
    } catch {
      return false
    }
  }

  markAuthFailed(t) {
    const f = this.file(t, '.authfail')
    try {
      this.ensureDirs()
      fs.writeFileSync(f, '', { mode: 0o600 })
      const d = new Date(this.now())
      fs.utimesSync(f, d, d)
    } catch {}
  }

  usable(t, s) {
    return Boolean(s?.accessToken) && !this.isRevoked(t, s.accessToken) && (!s.expiresAt || this.now() < s.expiresAt)
  }

  // ---------- lock (per server, shared by every launcher) ----------

  lockPath(t) {
    return this.file(t, '.lock')
  }

  async ownerOf(dir) {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'))
    } catch {
      return undefined
    }
  }

  // Whether the lock is held by a launcher that has ended. Returns the id
  // judged (null for a lock without an owner yet) or false.
  async staleId(dir) {
    const owner = await this.ownerOf(dir)
    if (!owner) {
      try {
        return this.now() - fs.statSync(dir).mtimeMs > LOCK_FRESH_MS ? null : false
      } catch {
        return false
      }
    }
    if (!pidAlive(owner.pid)) return owner.id
    const start = await this.startOf(owner.pid)
    if (start !== undefined && owner.start !== undefined && start !== owner.start) return owner.id
    return false
  }

  async reclaim(dir, id) {
    const moved = `${dir}.stale-${crypto.randomBytes(8).toString('hex')}`
    try {
      fs.renameSync(dir, moved)
    } catch {
      return
    }
    const owner = await this.ownerOf(moved)
    if ((owner?.id ?? null) === id) {
      fs.rmSync(moved, { recursive: true, force: true })
      this.log('mcp-oauth: reclaimed a lock of an ended launcher', dir)
      return
    }
    try {
      fs.renameSync(moved, dir)
    } catch {
      this.log('mcp-oauth: left a lock that changed while reclaiming it', moved)
    }
  }

  async acquire(t, deadline) {
    const dir = this.lockPath(t)
    for (;;) {
      try {
        this.ensureDirs()
        fs.mkdirSync(dir, { mode: 0o700 })
        fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, start: this.ownStart, id: this.lockId }), { mode: 0o600, flag: 'wx' })
        return { dir, id: this.lockId }
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
      const id = await this.staleId(dir)
      if (id !== false) {
        await this.reclaim(dir, id)
        continue
      }
      if (this.now() >= deadline) return undefined
      await sleep(LOCK_POLL_MS)
    }
  }

  async checkLock(t, lock) {
    const owner = await this.ownerOf(lock.dir)
    if (owner?.id !== lock.id) throw new Error(`lost the lock ${lock.dir}`)
  }

  async release(lock) {
    const owner = await this.ownerOf(lock.dir)
    if (owner?.id === lock.id) fs.rmSync(lock.dir, { recursive: true, force: true })
  }

  // ---------- HTTP ----------

  signal(outer) {
    return outer ? AbortSignal.any([outer, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) : AbortSignal.timeout(FETCH_TIMEOUT_MS)
  }

  async getJson(url, signal) {
    const res = await this.fetch(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: this.signal(signal) })
    if (!res.ok) {
      await res.body?.cancel()
      return undefined
    }
    return res.json()
  }

  async post(url, body, signal, headers = {}) {
    this.checkEndpoint(url)
    const res = await this.fetch(url, { method: 'POST', body, headers: { Accept: 'application/json', ...headers }, redirect: 'error', signal: this.signal(signal) })
    let json
    try {
      json = await res.json()
    } catch {
      json = undefined
    }
    return { status: res.status, ok: res.ok, json }
  }

  checkEndpoint(url) {
    const why = this.endpointProblem(url)
    if (why) throw new Error(`the endpoint ${url} ${why}; the sandbox could use it to get tokens of its own`)
  }

  // ---------- OAuth ----------

  async discover(t, signal) {
    let prmUrl
    let scope
    try {
      const res = await this.fetch(t.url, { headers: { Accept: 'application/json, text/event-stream' }, redirect: 'error', signal: this.signal(signal) })
      await res.body?.cancel()
      if (res.status === 401) {
        const p = bearerParams(res.headers.get('www-authenticate'))
        if (p.resource_metadata) prmUrl = httpsUrl(p.resource_metadata, 'resource_metadata').href
        scope = p.scope
      }
    } catch (e) {
      if (signal?.aborted) throw e
    }
    let prm
    for (const u of prmUrl ? [prmUrl] : prmUrls(t.url)) {
      prm = await this.getJson(u, signal).catch((e) => {
        if (signal?.aborted) throw e
        return undefined
      })
      if (prm) break
    }
    if (!prm) throw new Error('cannot get the protected resource metadata')
    const resource = checkedResource(prm, t.url)
    const servers = prm.authorization_servers
    if (!Array.isArray(servers) || typeof servers[0] !== 'string') throw new Error('the protected resource metadata has no authorization_servers')
    const issuer = httpsUrl(servers[0], 'the authorization server').href
    let meta
    for (const u of asMetadataUrls(issuer)) {
      meta = await this.getJson(u, signal).catch((e) => {
        if (signal?.aborted) throw e
        return undefined
      })
      if (meta) break
    }
    if (!meta) throw new Error(`cannot get the metadata of the authorization server ${issuer}`)
    const endpoints = checkedAsMetadata(meta, issuer)
    for (const u of Object.values(endpoints)) this.checkEndpoint(u)
    if (!scope && Array.isArray(prm.scopes_supported)) scope = prm.scopes_supported.filter((s) => typeof s === 'string').join(' ')
    return { resource, issuer, scope: scope || undefined, ...endpoints }
  }

  // Receive the redirect on 127.0.0.1 outside the sandbox.
  callbackServer(state, signal) {
    return new Promise((resolve, reject) => {
      let done
      const result = new Promise((res, rej) => {
        done = { res, rej }
      })
      const server = http.createServer((req, res) => {
        let u
        try {
          u = new URL(req.url, 'http://127.0.0.1')
        } catch {
          res.writeHead(400).end()
          return
        }
        if (u.pathname !== '/callback') {
          res.writeHead(404).end()
          return
        }
        if (u.searchParams.get('state') !== state) {
          res.writeHead(400, { 'Content-Type': 'text/plain' }).end('local-sandbox: the state does not match\n')
          return
        }
        const err = u.searchParams.get('error')
        const code = u.searchParams.get('code')
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(err ? `local-sandbox: authorization failed (${err}). You can close this tab.\n` : 'local-sandbox: authorized. You can close this tab.\n')
        if (err) done.rej(new Error(`the authorization server answered ${err}`))
        else if (code) done.res(code)
        else done.rej(new Error('the redirect has no code'))
      })
      server.on('error', reject)
      const close = () => server.close()
      result.then(close, close)
      signal?.addEventListener('abort', () => done.rej(new Error('the authentication timed out')), { once: true })
      server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, code: result, close }))
    })
  }

  clientAuth(client) {
    if (client.clientSecret && client.authMethod === 'client_secret_basic') {
      const basic = Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`).toString('base64')
      return { headers: { Authorization: `Basic ${basic}` }, params: {} }
    }
    const params = { client_id: client.clientId }
    if (client.clientSecret) params.client_secret = client.clientSecret
    return { headers: {}, params }
  }

  async authenticate(t, signal) {
    const d = await this.discover(t, signal)
    const state = b64url(crypto.randomBytes(24))
    const cb = await this.callbackServer(state, signal)
    try {
      const redirectUri = `http://127.0.0.1:${cb.port}/callback`
      const reg = await this.post(
        d.registrationEndpoint,
        JSON.stringify({
          client_name: 'local-sandbox',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          ...(d.scope ? { scope: d.scope } : {}),
        }),
        signal,
        { 'Content-Type': 'application/json' },
      )
      if (!reg.ok || typeof reg.json?.client_id !== 'string') throw new Error(`the client registration failed (HTTP ${reg.status}${reg.json?.error ? ` ${reg.json.error}` : ''})`)
      const client = {
        clientId: reg.json.client_id,
        clientSecret: typeof reg.json.client_secret === 'string' ? reg.json.client_secret : undefined,
        authMethod: reg.json.token_endpoint_auth_method,
      }
      const verifier = b64url(crypto.randomBytes(32))
      const challenge = b64url(crypto.createHash('sha256').update(verifier).digest())
      const authUrl = new URL(d.authorizationEndpoint)
      authUrl.searchParams.set('response_type', 'code')
      authUrl.searchParams.set('client_id', client.clientId)
      authUrl.searchParams.set('redirect_uri', redirectUri)
      authUrl.searchParams.set('code_challenge', challenge)
      authUrl.searchParams.set('code_challenge_method', 'S256')
      authUrl.searchParams.set('state', state)
      authUrl.searchParams.set('resource', d.resource)
      if (d.scope) authUrl.searchParams.set('scope', d.scope)
      if (authUrl.protocol !== 'https:') throw new Error('the authorization endpoint is not https')
      this.notify(`authenticate ${t.url} in the browser: ${authUrl.href}`)
      this.log('mcp-oauth: opening the authorization URL of', t.url, authUrl.href)
      if (!(await this.open(authUrl.href))) this.notify(`cannot open the browser; open the URL above for ${t.url}`)
      const code = await cb.code
      const auth = this.clientAuth(client)
      const tok = await this.post(
        d.tokenEndpoint,
        new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier, resource: d.resource, ...auth.params }),
        signal,
        { 'Content-Type': 'application/x-www-form-urlencoded', ...auth.headers },
      )
      if (!tok.ok) throw new Error(`the token request failed (HTTP ${tok.status}${tok.json?.error ? ` ${tok.json.error}` : ''})`)
      return { ...d, ...client, ...tokenFields(tok.json, this.now()) }
    } finally {
      cb.close()
    }
  }

  async refresh(s) {
    try {
      this.checkEndpoint(s.tokenEndpoint)
    } catch (e) {
      throw new OAuthError(e.message, 'rejected')
    }
    const auth = this.clientAuth(s)
    const r = await this.post(
      s.tokenEndpoint,
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: s.refreshToken, resource: s.resource, ...auth.params }),
      undefined,
      { 'Content-Type': 'application/x-www-form-urlencoded', ...auth.headers },
    )
    if (!r.ok) {
      const code = r.json?.error
      // A 4xx (but a timeout or rate limit) will not change by retrying:
      // drop the refresh token and authenticate again.
      const rejected = r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429
      throw new OAuthError(`the refresh failed (HTTP ${r.status}${code ? ` ${code}` : ''})`, rejected ? 'rejected' : 'failed')
    }
    const f = tokenFields(r.json, this.now())
    return { ...s, ...f, refreshToken: f.refreshToken ?? s.refreshToken }
  }

  // Refresh under the lock (the lock is held by the caller). Returns the new
  // store, or undefined; a rejected refresh token is removed.
  async refreshLocked(t, lock, s) {
    try {
      const next = await this.refresh(s)
      await this.write(t, lock, next)
      this.clearRevoked(t)
      this.refreshFailedAt.delete(t.hash)
      this.log('mcp-oauth: refreshed the token of', t.url)
      return next
    } catch (e) {
      this.lastRefreshError.set(t.hash, e.message)
      this.log('mcp-oauth: cannot refresh the token of', t.url, '-', e.message)
      if (e.code === 'rejected') {
        const { refreshToken, ...rest } = s
        await this.write(t, lock, rest)
      } else {
        this.refreshFailedAt.set(t.hash, this.now())
      }
      return undefined
    }
  }

  // Refresh in the background while the current token is still usable.
  backgroundRefresh(t) {
    if (this.refreshing.has(t.hash)) return
    const failed = this.refreshFailedAt.get(t.hash)
    if (failed !== undefined && this.now() - failed < REFRESH_RETRY_MS) return
    const p = (async () => {
      const lock = await this.acquire(t, this.now() + FETCH_TIMEOUT_MS)
      if (!lock) return
      try {
        const s = this.read(t)
        if (!s?.refreshToken || this.now() < refreshAt(s)) return
        await this.refreshLocked(t, lock, s)
      } finally {
        await this.release(lock)
      }
    })()
      .catch((e) => this.log('mcp-oauth: background refresh of', t.url, '-', e.message))
      .finally(() => this.refreshing.delete(t.hash))
    this.refreshing.set(t.hash, p)
  }

  // Get a token when none is usable: refresh, or authenticate. Shared by the
  // requests of this launcher; other launchers wait on the lock.
  obtain(t) {
    let p = this.inflight.get(t.hash)
    if (p) return p
    p = (async () => {
      if (this.authFailedRecently(t)) return { error: this.throttled(t) }
      const lock = await this.acquire(t, this.now() + REQUEST_WAIT_MS)
      if (!lock) {
        return { error: `the authentication of ${t.url} is in progress in another sclaude, or its lock ${this.lockPath(t)} is left (remove it if no sclaude is authenticating)` }
      }
      try {
        let s = this.read(t)
        if (this.usable(t, s)) return { token: s.accessToken }
        if (s?.refreshToken) {
          const next = await this.refreshLocked(t, lock, s)
          if (next && this.usable(t, next)) return { token: next.accessToken }
          s = this.read(t)
          if (s?.refreshToken) return { error: `cannot refresh the token of ${t.url} (${this.lastRefreshError.get(t.hash) ?? 'unknown error'}); reconnect with /mcp later` }
        }
        if (this.authFailedRecently(t)) return { error: this.throttled(t) }
        // 5 minutes from the start of the authentication, after the lock.
        const signal = AbortSignal.timeout(AUTH_TIMEOUT_MS)
        let next
        try {
          next = await this.authenticate(t, signal)
        } catch (e) {
          this.markAuthFailed(t)
          this.log('mcp-oauth: the authentication of', t.url, 'failed -', e.message)
          return { error: `the authentication of ${t.url} failed: ${e.message}` }
        }
        await this.write(t, lock, next)
        this.clearRevoked(t)
        this.log('mcp-oauth: authenticated', t.url)
        return { token: next.accessToken }
      } finally {
        await this.release(lock)
      }
    })()
      .catch((e) => {
        this.log('mcp-oauth:', t.url, '-', e.message)
        return { error: `cannot get the token of ${t.url}: ${e.message}` }
      })
      .finally(() => this.inflight.delete(t.hash))
    this.inflight.set(t.hash, p)
    return p
  }

  throttled(t) {
    return `the last authentication of ${t.url} failed; reconnect with /mcp of Claude Code in 30 seconds`
  }

  // { token } or { error }. Waits at most REQUEST_WAIT_MS; the authentication
  // goes on after the request gives up.
  async accessToken(t) {
    const s = this.read(t)
    if (this.usable(t, s)) {
      if (s.refreshToken && this.now() >= refreshAt(s)) this.backgroundRefresh(t)
      return { token: s.accessToken }
    }
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(
        () => resolve({ error: `the authentication of ${t.url} is not finished; finish it in the browser outside the sandbox, then reconnect with /mcp of Claude Code` }),
        REQUEST_WAIT_MS,
      )
    })
    try {
      return await Promise.race([this.obtain(t), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  // Whether a request is a write to a token or registration endpoint the
  // stores know, or a write with an unusual path spelling on such a host.
  authEndpointWrite(host, rawPath) {
    const p = normalizePath(rawPath)
    for (const s of this.stores()) {
      for (const e of [s.tokenEndpoint, s.registrationEndpoint]) {
        if (typeof e !== 'string') continue
        let u
        try {
          u = new URL(e)
        } catch {
          continue
        }
        if (u.hostname.toLowerCase() !== host) continue
        if (rawPath.includes('%') || rawPath.slice(1).includes('//')) return true
        if (normalizePath(u.pathname) === p) return true
      }
    }
    return false
  }
}

// ---------- checks at start (sclaude) ----------

export const hostOf = (h) => h.toLowerCase().replace(/\.$/, '')

// Why the config cannot be used: an mcpOAuth target overlapping an inject
// target, or on a host in writeAllow (Claude Code in the sandbox could get
// tokens of its own there). `injects` have { index, host, basePath }.
export function startProblems({ targets, injects, writeAllow, overlaps }) {
  const out = []
  for (const t of targets) {
    const inj = injects.find((e) => overlaps(e, t))
    if (inj) out.push(`mcpOAuth: ${t.url} overlaps inject[${inj.index}]`)
    if ((writeAllow ?? []).some((w) => typeof w?.host === 'string' && hostOf(w.host) === t.host)) {
      out.push(
        `mcpOAuth: ${t.host} is also in writeAllow. Remove it from writeAllow (Claude Code in the sandbox could get tokens of its own there), ` +
          'and list in mcpOAuth every MCP server of the host you use',
      )
    }
  }
  return out
}

// The sandbox's .credentials.json without the entries of the targets (the
// tokens Claude Code in the sandbox got for them before). Returns
// { cred, removed }; `cred` is the same object, changed.
export function withoutTargetTokens(cred, isTarget) {
  const entries = cred && typeof cred.mcpOAuth === 'object' && cred.mcpOAuth !== null ? cred.mcpOAuth : undefined
  let removed = 0
  for (const [k, v] of Object.entries(entries ?? {})) {
    let u
    try {
      u = new URL(v?.serverUrl)
    } catch {
      continue
    }
    if (isTarget(hostOf(u.hostname), u.pathname)) {
      delete entries[k]
      removed++
    }
  }
  return { cred, removed }
}

// Print the packages of bun.lock as a snapshot for GitHub's dependency
// submission API. GitHub doesn't read bun.lock, so without this it doesn't know
// the transitive dependencies and has no Dependabot alerts for them.
// Usage: bun scripts/dependency-snapshot.mjs (in GitHub Actions)
import fs from 'node:fs'
import path from 'node:path'

const LOCKFILE_VERSION = 2
const NAME_REGEXP = /^(@[a-z0-9~_.-]+\/)?[a-z0-9~_.-]+$/i
const VERSION_REGEXP = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/

// The packages of bun.lock by package URL. Anything unexpected is an error:
// a package left out silently would never get an alert.
export function resolvePackages(lock) {
  if (lock.lockfileVersion !== LOCKFILE_VERSION) {
    throw new Error(`bun.lock has an unsupported lockfileVersion: ${lock.lockfileVersion}`)
  }
  const root = lock.workspaces?.['']
  if (!root || !lock.packages) throw new Error('bun.lock has no root workspace or no packages')
  const direct = new Set(
    ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap((k) => Object.keys(root[k] ?? {})),
  )

  const resolved = {}
  for (const [key, [spec, registry]] of Object.entries(lock.packages)) {
    const at = spec.lastIndexOf('@')
    const name = spec.slice(0, at)
    const version = spec.slice(at + 1)
    // registry is empty for the npm registry. Packages from git, files and
    // URLs have no version here.
    if (!NAME_REGEXP.test(name) || !VERSION_REGEXP.test(version) || registry !== '') {
      throw new Error(`bun.lock has a package that is not from the npm registry: ${key} (${spec})`)
    }
    const purl = `pkg:npm/${name.replace('@', '%40')}@${encodeURIComponent(version)}`
    // The same version can be under several keys (e.g. "ms" and "debug/ms").
    const relationship = direct.has(key) || resolved[purl]?.relationship === 'direct' ? 'direct' : 'indirect'
    resolved[purl] = { package_url: purl, relationship }
  }
  return resolved
}

export function createSnapshot(lock, { sha, ref, repository, runId, serverUrl, now }) {
  const url = `${serverUrl}/${repository}`
  return {
    version: 0,
    sha,
    ref,
    // GitHub uses only the latest snapshot of each pair of correlator and
    // detector name. Keep both as they are, or the last snapshot sent with the
    // old names stays in the dependency graph.
    job: { id: runId, correlator: 'bun.lock', html_url: `${url}/actions/runs/${runId}` },
    detector: { name: 'local-sandbox-bun-lock', version: '1.0.0', url },
    scanned: now.toISOString(),
    manifests: {
      'bun.lock': {
        name: 'bun.lock',
        file: { source_location: 'bun.lock' },
        resolved: resolvePackages(lock),
      },
    },
  }
}

export function readLock(file = path.join(import.meta.dirname, '..', 'bun.lock')) {
  return Bun.JSONC.parse(fs.readFileSync(file, 'utf8'))
}

function env(name) {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

if (import.meta.main) {
  const snapshot = createSnapshot(readLock(), {
    sha: env('GITHUB_SHA'),
    ref: env('GITHUB_REF'),
    repository: env('GITHUB_REPOSITORY'),
    runId: env('GITHUB_RUN_ID'),
    serverUrl: env('GITHUB_SERVER_URL'),
    now: new Date(),
  })
  console.log(JSON.stringify(snapshot))
}

// Check the ref updates at the head of a git receive-pack (push) request.
// Accept only the expected shapes; anything else is refused (fail closed).
export const RECEIVE_PACK_MAX_BYTES = 64 * 1024

const PROTECTED_REFS = new Set(['refs/heads/main', 'refs/heads/master'])

// Returns a reason to refuse the push, or undefined to accept it.
export async function receivePackRefusal(request) {
  const enc = (request.headers.get('content-encoding') ?? '').trim().toLowerCase()
  if (enc !== '' && enc !== 'identity') return `Content-Encoding ${enc} is not allowed for git push`
  if (!request.body) return undefined
  const reader = request.body.getReader()
  let buf = Buffer.alloc(0)
  let pos = 0
  const need = async (n) => {
    while (buf.length - pos < n) {
      if (buf.length > RECEIVE_PACK_MAX_BYTES) return false
      const { done, value } = await reader.read()
      if (done) return false
      buf = Buffer.concat([buf, Buffer.from(value)])
    }
    return true
  }
  try {
    for (;;) {
      if (!(await need(4))) return 'malformed push request'
      const lenHex = buf.subarray(pos, pos + 4).toString('latin1')
      if (!/^[0-9a-f]{4}$/.test(lenHex)) return 'malformed push request'
      const len = Number.parseInt(lenHex, 16)
      if (len === 0) return undefined // flush-pkt: end of the ref updates
      if (len < 5 || pos + len > RECEIVE_PACK_MAX_BYTES) return 'malformed push request'
      if (!(await need(len))) return 'malformed push request'
      let line = buf.subarray(pos + 4, pos + len).toString('latin1')
      pos += len
      const nul = line.indexOf('\0')
      if (nul !== -1) line = line.slice(0, nul)
      line = line.replace(/\n$/, '')
      if (/^shallow ([0-9a-f]{40}|[0-9a-f]{64})$/.test(line)) continue
      const m = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/.exec(line)
      if (!m) return 'unexpected line in push request'
      if (PROTECTED_REFS.has(m[3].toLowerCase())) {
        return `pushing to ${m[3]} is not allowed in the sandbox; push a branch and open a pull request`
      }
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

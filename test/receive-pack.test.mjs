// node --test test/
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { receivePackRefusal } from '../lib/receive-pack.mjs'

const Z = '0'.repeat(40)
const N = '1'.repeat(40)
const pkt = (s) => Buffer.concat([Buffer.from((Buffer.byteLength(s) + 4).toString(16).padStart(4, '0')), Buffer.from(s)])
const flush = Buffer.from('0000')
const req = (body, headers = {}) =>
  new Request('https://github.com/example-org/x.git/git-receive-pack', { method: 'POST', body, headers })
const update = (ref, caps = '') => pkt(`${Z} ${N} ${ref}${caps ? `\0${caps}` : ''}\n`)

test('accepts a feature branch', async () => {
  assert.equal(await receivePackRefusal(req(Buffer.concat([update('refs/heads/feature', 'report-status'), flush, Buffer.from('PACK...')]))), undefined)
})

test('accepts shallow lines and several updates', async () => {
  const body = Buffer.concat([pkt(`shallow ${N}`), update('refs/heads/a', 'report-status'), update('refs/tags/v1'), flush])
  assert.equal(await receivePackRefusal(req(body)), undefined)
})

test('accepts sha256 object names', async () => {
  const body = Buffer.concat([pkt(`${'0'.repeat(64)} ${'2'.repeat(64)} refs/heads/a\0report-status`), flush])
  assert.equal(await receivePackRefusal(req(body)), undefined)
})

for (const ref of ['refs/heads/main', 'refs/heads/MAIN', 'refs/heads/master', 'refs/heads/Master']) {
  test(`refuses ${ref}`, async () => {
    assert.match(await receivePackRefusal(req(Buffer.concat([update(ref, 'report-status'), flush]))), /not allowed/)
  })
}

test('refuses main after another update', async () => {
  const body = Buffer.concat([update('refs/heads/a', 'report-status'), update('refs/heads/main'), flush])
  assert.match(await receivePackRefusal(req(body)), /refs\/heads\/main/)
})

test('refuses gzip', async () => {
  const body = gzipSync(Buffer.concat([update('refs/heads/main', 'report-status'), flush]))
  assert.match(await receivePackRefusal(req(body, { 'content-encoding': 'gzip' })), /Content-Encoding/)
})

test('refuses push-cert', async () => {
  const body = Buffer.concat([pkt('push-cert\0report-status'), pkt('certificate version 0.1\n'), flush])
  assert.match(await receivePackRefusal(req(body)), /unexpected line/)
})

test('refuses a body without a flush-pkt', async () => {
  assert.match(await receivePackRefusal(req(update('refs/heads/a'))), /malformed/)
})

test('refuses a bad length', async () => {
  assert.match(await receivePackRefusal(req(Buffer.from('zzzz'))), /malformed/)
})

test('refuses ref updates over the size limit', async () => {
  const many = Array.from({ length: 1000 }, (_, i) => update(`refs/heads/b${i}`))
  assert.match(await receivePackRefusal(req(Buffer.concat([...many, flush]))), /malformed/)
})

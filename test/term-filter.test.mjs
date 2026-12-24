import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TermFilter, escapeBytes, escapeConsole, escapeControls, escapeNewlines, setConsoleSink } from '../lib/term-filter.mjs'

const E = '\x1b'

// Filter `chunks` (strings of bytes as latin1, or Buffers) and return the
// output as latin1 with the filter.
function run(...chunks) {
  const f = new TermFilter()
  const out = chunks.map((c) => f.push(Buffer.isBuffer(c) ? c : Buffer.from(c, 'latin1')))
  f.end()
  return { out: Buffer.concat(out).toString('latin1'), f }
}
const pass = (s) => assert.equal(run(s).out, s, JSON.stringify(s))
const drop = (s, rest = '') => assert.equal(run(s + rest).out, rest, JSON.stringify(s))

test('text and the allowed C0 controls pass', () => {
  pass('hello, world ~!@#$%^&*()_+{}|:"<>?`-=[]\\;\',./')
  pass('\x07\x08\t\n\x0b\x0c\r')
})

test('other C0 controls and DEL are removed one by one', () => {
  for (const b of [0x00, 0x01, 0x05, 0x0e, 0x0f, 0x11, 0x18, 0x1a, 0x1f, 0x7f]) {
    assert.equal(run(`a${String.fromCharCode(b)}b`).out, 'ab', b.toString(16))
  }
  const { f } = run('\x05\x05')
  assert.equal(f.stats().count, 2)
})

test('valid UTF-8 passes', () => {
  const s = Buffer.from('日本語 é 😀 \u00a0 \u{10ffff}')
  const f = new TermFilter()
  assert.deepEqual(f.push(s), s)
})

test('C1 controls in UTF-8 are removed', () => {
  assert.equal(run('a\xc2\x9b6nb').out, 'a6nb')
  assert.equal(run('a\xc2\x80\xc2\x9fb').out, 'ab')
  // U+00A0 is not a C1 control.
  assert.equal(run('\xc2\xa0').out, '\xc2\xa0')
})

test('invalid UTF-8 becomes U+FFFD, one per maximal subpart', () => {
  const R = '\xef\xbf\xbd'
  // Lone continuation bytes and invalid lead bytes.
  assert.equal(run('a\x9bb').out, `a${R}b`)
  assert.equal(run('\x80\xbf\xc0\xc1\xf5\xff').out, R.repeat(6))
  // Overlong encodings of ESC and of U+009B (CSI).
  assert.equal(run('\xc0\x9b[6n').out, `${R}${R}[6n`)
  assert.equal(run('\xe0\x82\x9b6n').out, `${R}${R}${R}6n`)
  assert.equal(run('\xf0\x80\x80\x80').out, R.repeat(4))
  // Surrogates and code points above U+10FFFF.
  assert.equal(run('\xed\xa0\x80').out, R.repeat(3))
  assert.equal(run('\xf4\x90\x80\x80').out, R.repeat(4))
  // A truncated character: the byte that does not fit is judged again.
  assert.equal(run('\xe3\x41').out, `${R}A`)
  assert.equal(run('\xe3\x81\x1b[31m').out, `${R}\x1b[31m`)
  // Cut off at the end.
  assert.equal(run('a\xe3\x81').out, 'a')
})

test('a UTF-8 character split between chunks is joined', () => {
  const b = Buffer.from('あ')
  const { out } = run(b.subarray(0, 1), b.subarray(1, 2), b.subarray(2))
  assert.equal(Buffer.from(out, 'latin1').toString(), 'あ')
})

test('the allowed CSIs pass', () => {
  for (const f of 'mABCDEFGHfdJKX@PLMST') {
    pass(`${E}[${f}`)
    pass(`${E}[1;2${f}`)
  }
  pass(`${E}[38;2;255;0;0m${E}[38:5:1m${E}[0m`)
  pass(`${E}[s${E}[u`)
  pass(`${E}[?25l${E}[?25h`)
  pass(`${E}[?7l${E}[?7h`)
})

test('other CSIs are removed whole', () => {
  for (const s of ['[6n', '[5n', '[c', '[>c', '[=c', '[21t', '[14t', '[?2004h', '[?1049h', '[?25$p', '[ q', '[!p', '[1s', '[1;2u', '[?u', '[>1u', '[?1000h', '[20h', '[?6n', '[x', '[r', '[1;24r', '[?7;25l', '[?07l', '[7l', '[?7$p', '[?7s']) {
    drop(`${E}${s}`, 'z')
  }
  // Not ended yet when another byte comes.
  drop(`${E}[?25`, '\n')
  // A parameter byte after an intermediate byte.
  drop(`${E}[1$2m`, 'z')
})

test('a byte that cannot be in a CSI ends it and is judged again', () => {
  assert.equal(run(`${E}[12\nab`).out, '\nab')
  assert.equal(run(Buffer.from(`${E}[12あ`)).out, Buffer.from('あ').toString('latin1'))
  assert.equal(run(`${E}[12${E}[31m`).out, `${E}[31m`)
  assert.equal(run(`${E}[1 \rz`).out, '\rz')
})

test('a CSI longer than 256 bytes with its final byte is removed up to and with its final byte', () => {
  const long = `${E}[${'1;'.repeat(200)}`
  assert.equal(run(`${long}mz`).out, 'z')
  // Dropped across chunks.
  assert.equal(run(long, '1;1;', 'mz').out, 'z')
  // A byte out of the CSI stops the removal.
  assert.equal(run(`${long}\nz`).out, '\nz')
  // Exactly 256 bytes still passes.
  const fit = `${E}[${'1'.repeat(253)}m`
  assert.equal(fit.length, 256)
  pass(fit)
  drop(`${E}[${'1'.repeat(254)}m`, 'z')
})

test('the allowed ESC sequences pass', () => {
  pass(`${E}7${E}8${E}M`)
  pass(`${E}(B${E}(0${E})B`)
  // tput sgr0
  pass(`${E}(B${E}[m`)
})

test('other ESC sequences are removed whole', () => {
  for (const s of ['c', 'Z', '=', '>', 'D', 'E', 'H', ' G', '#8', '( %5', '(%5', '$%@']) drop(`${E}${s}`, 'z')
  // Not ended yet when another byte comes.
  drop(`${E}( %`, '\n')
})

test('an ESC sequence cut by a byte out of it removes only ESC and its intermediates', () => {
  assert.equal(run(`${E}\nz`).out, '\nz')
  assert.equal(run(`${E}#\nz`).out, '\nz')
  assert.equal(run(`${E}(\nz`).out, '\nz')
  assert.equal(run(Buffer.from(`${E}(あ`)).out, Buffer.from('あ').toString('latin1'))
  assert.equal(run(`${E}${E}[31m`).out, `${E}[31m`)
  assert.equal(run(`${E}(${E}7`).out, `${E}7`)
})

test('OSC, DCS, APC, PM and SOS are removed with their terminators', () => {
  for (const intro of [']', 'P', '_', '^', 'X']) {
    for (const end of ['\x07', '\x18', '\x1a', `${E}\\`]) drop(`${E}${intro}0;日本\nx${end}`, 'z')
  }
  drop(`${E}]52;c;?\x07`, 'z')
  drop(`${E}P$qm${E}\\`, 'z')
  drop(`${E}P+q544e${E}\\`, 'z')
  drop(`${E}]8;;file:///etc/passwd${E}\\`, 'z')
})

test('an ESC in a string ends it and starts a new sequence', () => {
  assert.equal(run(`${E}]0;t${E}[31mz`).out, `${E}[31mz`)
  assert.equal(run(`${E}]0;t${E}${E}[31mz`).out, `${E}[31mz`)
})

test('a string never ended removes everything after its start', () => {
  assert.equal(run(`a${E}]0;`, 'title\n', 'more').out, 'a')
})

test('sequences split between chunks are joined, and nothing of them is written before', () => {
  const f = new TermFilter()
  assert.equal(f.push(Buffer.from(`a${E}`)).toString(), 'a')
  assert.equal(f.push(Buffer.from('[3')).toString(), '')
  assert.equal(f.push(Buffer.from('1mb')).toString(), `${E}[31mb`)
  assert.equal(f.push(Buffer.from(`${E}[`)).toString(), '')
  assert.equal(f.push(Buffer.from('6')).toString(), '')
  assert.equal(f.push(Buffer.from('nc')).toString(), 'c')
  assert.equal(f.push(Buffer.from(`${E}]0`)).toString(), '')
  assert.equal(f.push(Buffer.from(`;t${E}`)).toString(), '')
  assert.equal(f.push(Buffer.from('\\d')).toString(), 'd')
})

// What restore() gives: the bytes written and the names of the states.
function restored(f) {
  const { bytes, restored } = f.restore()
  return [bytes.toString('latin1'), restored]
}

test('restore sets back auto-wrap when the last ?7 passed turned it off', () => {
  const f = new TermFilter()
  assert.deepEqual(restored(f), ['', []])
  f.push(Buffer.from(`${E}[?7l\rspin`))
  f.push(Buffer.from(`${E}[?7h`))
  assert.deepEqual(restored(f), ['', []])
  f.push(Buffer.from(`${E}[?7l`))
  // Removed sequences change nothing.
  f.push(Buffer.from(`${E}[?7;25h${E}[?07h${E}[7h`))
  f.end()
  assert.deepEqual(restored(f), [`${E}[?7h`, ['autowrap']])
  // Once restored, the states are the defaults.
  assert.deepEqual(restored(f), ['', []])
})

test('restore follows ?7 split between chunks, and not one cut off at the end', () => {
  const f = new TermFilter()
  assert.equal(f.push(Buffer.from(`${E}[?`)).toString(), '')
  assert.equal(f.push(Buffer.from('7')).toString(), '')
  assert.equal(f.push(Buffer.from('l')).toString(), `${E}[?7l`)
  assert.equal(f.push(Buffer.from(`${E}[?7`)).toString(), '')
  f.end()
  assert.deepEqual(restored(f), [`${E}[?7h`, ['autowrap']])

  const g = new TermFilter()
  g.push(Buffer.from(`${E}[?7`))
  g.end()
  assert.deepEqual(restored(g), ['', []])
  assert.equal(g.stats().count, 1)
})

test('autoWrapOff tells whether the last ?7 passed turned auto-wrap off, not removed ones', () => {
  const f = new TermFilter()
  assert.equal(f.autoWrapOff, false)
  f.push(Buffer.from(`${E}[?7l\rspin`))
  assert.equal(f.autoWrapOff, true)
  f.push(Buffer.from(`${E}[?7h`))
  assert.equal(f.autoWrapOff, false)
  f.push(Buffer.from(`${E}[?7l`))
  f.push(Buffer.from(`${E}[?7;25h${E}[?07h${E}[7h`))
  assert.equal(f.autoWrapOff, true)
  f.end()
  assert.equal(f.autoWrapOff, true)
})

test('autoWrapOff follows ?7 split between chunks, and not one cut off at the end', () => {
  const f = new TermFilter()
  assert.equal(f.push(Buffer.from(`${E}[?`)).toString(), '')
  assert.equal(f.push(Buffer.from('7')).toString(), '')
  assert.equal(f.push(Buffer.from('l')).toString(), `${E}[?7l`)
  assert.equal(f.autoWrapOff, true)
  f.push(Buffer.from(`${E}[?7`))
  f.end()
  assert.equal(f.autoWrapOff, true)

  const g = new TermFilter()
  g.push(Buffer.from(`${E}[?7`))
  g.end()
  assert.equal(g.autoWrapOff, false)
})

test('cursorHidden tells whether the last ?25 passed hid the cursor, also split between chunks', () => {
  const f = new TermFilter()
  assert.equal(f.cursorHidden, false)
  f.push(Buffer.from(`${E}[?25l`))
  assert.equal(f.cursorHidden, true)
  f.push(Buffer.from(`${E}[?25h`))
  assert.equal(f.cursorHidden, false)
  assert.equal(f.push(Buffer.from(`${E}[?2`)).toString(), '')
  assert.equal(f.push(Buffer.from('5l')).toString(), `${E}[?25l`)
  assert.equal(f.cursorHidden, true)
  // Removed sequences change nothing.
  f.push(Buffer.from(`${E}[?7;25h${E}[?025h${E}[25h`))
  assert.equal(f.cursorHidden, true)
  // ?7 does not change the cursor, nor ?25 auto-wrap.
  f.push(Buffer.from(`${E}[?7l`))
  assert.equal(f.cursorHidden, true)
  f.push(Buffer.from(`${E}[?25h`))
  assert.equal(f.autoWrapOff, true)
})

test('wrapSeq and cursorSeq count the ?7 and ?25 passed, not the removed ones', () => {
  const f = new TermFilter()
  assert.deepEqual([f.wrapSeq, f.cursorSeq], [0, 0])
  f.push(Buffer.from(`${E}[?7l${E}[?7l${E}[?25h`))
  assert.deepEqual([f.wrapSeq, f.cursorSeq], [2, 1])
  f.push(Buffer.from(`${E}[?7;25l${E}[?07h${E}[31m`))
  assert.deepEqual([f.wrapSeq, f.cursorSeq], [2, 1])
  f.push(Buffer.from(`${E}[?`))
  assert.deepEqual([f.wrapSeq, f.cursorSeq], [2, 1])
  f.push(Buffer.from('25l'))
  assert.deepEqual([f.wrapSeq, f.cursorSeq], [2, 2])
})

test('autoWrapOff and cursorHidden follow only ?7 and ?25, unlike restore', () => {
  const f = new TermFilter()
  f.push(Buffer.from(`${E}[?7l${E}[?25l`))
  assert.deepEqual([f.autoWrapOff, f.cursorHidden], [true, true])
  f.push(Buffer.from(`${E}[?7h${E}[?25h${E}8${E}[u`))
  // ESC 8 / ESC[u make restore() turn auto-wrap on, but no ?7 passed.
  assert.deepEqual([f.autoWrapOff, f.cursorHidden], [false, false])
  assert.deepEqual([f.wrapSeq, f.cursorSeq], [2, 2])
  // restore() does not change them.
  f.push(Buffer.from(`${E}[?7l`))
  f.restore()
  assert.equal(f.autoWrapOff, true)
})

test('restore sets back the attributes unless an SGR passed last resets them all', () => {
  for (const [s, changed] of [
    [`${E}[31m`, true],
    [`${E}[0;31m`, true],
    // Reset in effect, but taken as changed: restoring once more does no harm.
    [`${E}[31;0m`, true],
    [`${E}[4:0m`, true],
    [`${E}[8m`, true],
    [`${E}[31m${E}[m`, false],
    [`${E}[31m${E}[0m`, false],
    [`${E}[31m${E}[0;00m`, false],
    [`${E}[31m${E}[;m`, false],
  ]) {
    const f = new TermFilter()
    f.push(Buffer.from(s))
    assert.deepEqual(restored(f), changed ? [`${E}[0m`, ['sgr']] : ['', []], s)
  }
})

test('restore shows the cursor hidden by the last ?25 passed', () => {
  const f = new TermFilter()
  f.push(Buffer.from(`${E}[?25l`))
  assert.deepEqual(restored(f), [`${E}[?25h`, ['cursor']])
  f.push(Buffer.from(`${E}[?25l${E}[?25h`))
  assert.deepEqual(restored(f), ['', []])
})

test('restore sets back G0 to ASCII, and leaves G1 alone', () => {
  const f = new TermFilter()
  f.push(Buffer.from(`${E}(0qqq`))
  assert.deepEqual(restored(f), [`${E}(B`, ['charset']])
  f.push(Buffer.from(`${E}(0${E}(B`))
  assert.deepEqual(restored(f), ['', []])
  // SO, which would use G1, is removed.
  f.push(Buffer.from(`${E})0\x0e`))
  assert.deepEqual(restored(f), ['', []])
  f.push(Buffer.from(`${E}(A`))
  assert.deepEqual(restored(f), [`${E}(B`, ['charset']])
})

test('restore takes ESC 8 and ESC[u as changing the attributes, G0 and auto-wrap', () => {
  for (const s of [`${E}7${E}8`, `${E}[s${E}[u`]) {
    const f = new TermFilter()
    f.push(Buffer.from(s))
    assert.deepEqual(restored(f), [`${E}[0m${E}(B${E}[?7h`, ['sgr', 'charset', 'autowrap']], s)
  }
  // ESC 7 alone changes nothing on the screen.
  const f = new TermFilter()
  f.push(Buffer.from(`${E}7${E}[s`))
  assert.deepEqual(restored(f), ['', []])
})

test('restore writes the states in a fixed order', () => {
  const f = new TermFilter()
  f.push(Buffer.from(`${E}[?7l${E}(0${E}[?25l${E}[1m`))
  assert.deepEqual(restored(f), [`${E}[0m${E}[?25h${E}(B${E}[?7h`, ['sgr', 'cursor', 'charset', 'autowrap']])
})

test('removed sequences and what end() drops do not change the states', () => {
  const f = new TermFilter()
  // Not passed: with an intermediate, too long, split and never ended.
  f.push(Buffer.from(`${E}[1$m${E}[?25;7l${E}[${'1'.repeat(300)}m${E}]0;[31m\x07${E}[3`))
  f.end()
  assert.deepEqual(restored(f), ['', []])
})

test('states split between chunks are tracked once the sequence passes', () => {
  const f = new TermFilter()
  f.push(Buffer.from(`${E}[3`))
  assert.deepEqual(restored(f), ['', []])
  f.push(Buffer.from('1m'))
  assert.deepEqual(restored(f), [`${E}[0m`, ['sgr']])
})

test('taint takes every state as changed, even one a passed sequence set back', () => {
  const f = new TermFilter()
  f.push(Buffer.from(`${E}[31m${E}[0m`))
  f.taint()
  assert.deepEqual(restored(f), [`${E}]8;;${E}\\${E}[0m${E}[?25h${E}(B${E}[?7h`, ['link', 'sgr', 'cursor', 'charset', 'autowrap']])
})

test('restore ends no link without a failed write, even with a link left open', () => {
  const f = new TermFilter()
  // push() ends it with the chunk.
  assert.equal(f.push(Buffer.from(`${E}]8;;https://example.com/${E}\\link`)).toString('latin1'), `${E}]8;;https://example.com/${E}\\link${E}]8;;${E}\\`)
  f.end()
  assert.deepEqual(restored(f), ['', []])
})

test('a link ended after a failed write is not ended again by restore', () => {
  const set = `${E}[0m${E}[?25h${E}(B${E}[?7h`
  // The end push() adds to a chunk with a link left open.
  let f = new TermFilter()
  f.taint()
  f.push(Buffer.from(`${set}${E}]8;;https://example.com/${E}\\link`))
  assert.deepEqual(restored(f), ['', []])
  // The end the command wrote (and when the link waits to be started again).
  for (const pre of ['', `${E}]8;;https://example.com/${E}\\a`]) {
    f = new TermFilter()
    if (pre) f.push(Buffer.from(pre))
    f.taint()
    f.push(Buffer.from(`${set}b${E}]8;;${E}\\`))
    assert.deepEqual(restored(f), ['', []], pre)
  }
  // A failed write after the end takes the link as open again.
  f = new TermFilter()
  f.taint()
  f.push(Buffer.from(`${set}${E}]8;;${E}\\`))
  f.taint()
  assert.deepEqual(restored(f)[1], ['link', 'sgr', 'cursor', 'charset', 'autowrap'])
})

test('restore ends only the link when the other states were set back after a failed write', () => {
  const f = new TermFilter()
  f.taint()
  f.push(Buffer.from(`${E}[0m${E}[?25h${E}(B${E}[?7h`))
  assert.deepEqual(restored(f), [`${E}]8;;${E}\\`, ['link']])
})

test('end removes what is held back, and can be called twice', () => {
  for (const s of [E, `${E}[31`, `${E}(`, `${E}#`, `${E}]0;t`, `${E}]0;t${E}`, `${E}[${'1'.repeat(300)}`, '\xe3\x81']) {
    const f = new TermFilter()
    assert.equal(f.push(Buffer.from(`a${s}`, 'latin1')).toString(), 'a')
    f.end()
    f.end()
    assert.equal(f.stats().count, 1, JSON.stringify(s))
    // Back to the start.
    assert.equal(f.push(Buffer.from(`${E}[31m`)).toString(), `${E}[31m`)
  }
})

test('stats counts what was removed and keeps the first 5, escaped and cut at 32 bytes', () => {
  const { f } = run(`${E}[6n${E}[c${E}]0;${'t'.repeat(100)}\x07\x05${E}[5n${E}Z\x9b`)
  const { count, samples } = f.stats()
  assert.equal(count, 7)
  assert.deepEqual(samples, ['\\x1B[6n', '\\x1B[c', `\\x1B]0;${'t'.repeat(28)}`, '\\x05', '\\x1B[5n'])
})

test('stats escapes everything but printable ASCII, and the backslash', () => {
  const { f } = run(`${E}]0;\xc2\x9b\x9b\\ a${E}\\`)
  assert.deepEqual(f.stats().samples, ['\\x1B]0;\\xC2\\x9B\\x9B\\x5C a\\x1B\\x5C'])
  assert.equal(escapeBytes([0x41, 0x5c, 0x7f, 0x20]), 'A\\x5C\\x7F ')
})

// OSC 8 (links)
const ST = `${E}\\`
const open = (params, uri) => `${E}]8;${params};${uri}${ST}`
const CLOSE = `${E}]8;;${ST}`
// A link left open at the end of a chunk is ended there.
const passOpen = (s) => assert.equal(run(s).out, s + CLOSE, JSON.stringify(s))

test('an http or https OSC 8 passes, with ST at the end', () => {
  pass(`a${open('', 'https://example.com/a?b=c;d#e')}link${CLOSE}b`)
  passOpen(open('', 'http://x'))
  // The scheme in any case.
  passOpen(open('', 'HTTPS://example.com/'))
  passOpen(open('', 'Http://example.com/'))
  // Ended with BEL: written with ST.
  assert.equal(run(`${E}]8;;https://x\x07l${E}]8;;\x07`).out, `${open('', 'https://x')}l${CLOSE}`)
  const { f } = run(`${open('', 'https://x')}l${CLOSE}`)
  assert.equal(f.stats().count, 0)
})

test('the end of a link passes without its params', () => {
  assert.equal(run(`${E}]8;id=1;${ST}`).out, CLOSE)
})

test('only the first id parameter is kept', () => {
  assert.equal(run(open('id=a:foo=1:id=b', 'https://x')).out, open('id=a', 'https://x') + CLOSE)
  assert.equal(run(open('foo=1:id=a', 'https://x')).out, open('id=a', 'https://x') + CLOSE)
  assert.equal(run(open('foo=1', 'https://x')).out, open('', 'https://x') + CLOSE)
  // An empty id is not kept.
  assert.equal(run(open('id=:id=b', 'https://x')).out, open('id=b', 'https://x') + CLOSE)
  assert.equal(run(open('id', 'https://x')).out, open('', 'https://x') + CLOSE)
})

test('other schemes and malformed OSC 8 are removed', () => {
  for (const uri of ['file:///etc/passwd', 'ssh://host', 'javascript:alert(1)', 'example.com', 'https://', 'https:x', ' https://x']) {
    drop(open('', uri), 'rest')
  }
  // No ';' after the params.
  drop(`${E}]8;https://x${ST}`, 'rest')
  drop(`${E}]8;${ST}`, 'rest')
  // Other OSCs, and OSC 8 without ';'.
  drop(`${E}]0;title${ST}`, 'rest')
  drop(`${E}]80;x${ST}`, 'rest')
  drop(`${E}]8x;;https://x${ST}`, 'rest')
  drop(`${E}]${ST}`, 'rest')
  const { f } = run(open('', 'file:///x'))
  assert.deepEqual(f.stats(), { count: 1, samples: ['\\x1B]8;;file:///x\\x1B\\x5C'] })
})

test('an OSC 8 with a byte other than printable ASCII but space is removed up to its end', () => {
  for (const b of ['\x00', '\x01', '\x09', '\x0a', ' ', '\x7f', '\x80', '\x9b', '\xc2\x9b', '\xe6\x97\xa5']) {
    drop(open('', `https://x/${b}y`), 'rest')
    drop(open(`id=${b}`, 'https://x'), 'rest')
  }
  // Removed up to BEL too.
  drop(`${E}]8;;https://x/ y\x07`, 'rest')
  // Percent-encoded passes.
  passOpen(open('', 'https://x/%E6%97%A5'))
  const { f } = run(open('', 'https://x/ y'))
  assert.equal(f.stats().count, 1)
})

test('the params up to 256 bytes and the URI up to 2083 bytes pass', () => {
  const id = `id=${'a'.repeat(253)}`
  const uri = `https://${'a'.repeat(2083 - 8)}`
  passOpen(open(id, uri))
  drop(open(`${id}a`, 'https://x'), 'rest')
  drop(open('', `${uri}a`), 'rest')
  // Removed byte by byte: a huge one is removed whole, up to its end.
  drop(open('', `https://${'a'.repeat(100000)}`), 'rest')
  const { f } = run(open('', `${uri}a`))
  assert.deepEqual(f.stats(), { count: 1, samples: [escapeBytes(Buffer.from(`${E}]8;;${uri}`.slice(0, 32), 'latin1'))] })
})

test('CAN, SUB and ESC end an OSC 8, which is removed', () => {
  drop(`${E}]8;;https://x\x18`, 'rest')
  drop(`${E}]8;;https://x\x1a`, 'rest')
  drop(`${E}]8\x18`, 'rest')
  // An ESC but ESC \ starts a new sequence.
  assert.equal(run(`${E}]8;;https://x${E}[31mred`).out, `${E}[31mred`)
  assert.equal(run(`${E}]8;;https://x${E}]8;;https://y${ST}`).out, open('', 'https://y') + CLOSE)
  assert.equal(run(`${E}]8${E}[31m`).out, `${E}[31m`)
  const { f } = run(`${E}]8;;https://x${E}[31m`)
  assert.deepEqual(f.stats(), { count: 1, samples: ['\\x1B]8;;https://x\\x1B'] })
})

test('an OSC 8 split between chunks is judged with the rest', () => {
  const s = `a${open('id=1', 'https://example.com/')}link${CLOSE}b`
  const f = new TermFilter()
  const out = []
  for (const c of Buffer.from(s, 'latin1')) out.push(f.push(Buffer.from([c])))
  f.end()
  // Each chunk written while the link is open ends it, and the next starts
  // it again.
  const o = open('id=1', 'https://example.com/')
  const link = Array.from('link', (c) => `${o}${c}${CLOSE}`).join('')
  assert.equal(Buffer.concat(out).toString('latin1'), `a${o}${CLOSE}${link}${CLOSE}b`)
  // Nothing of it is written before it is judged.
  const g = new TermFilter()
  assert.equal(g.push(Buffer.from(`a${E}]8;;https://x`, 'latin1')).toString('latin1'), 'a')
  assert.equal(g.push(Buffer.from(`${E}`, 'latin1')).length, 0)
  assert.equal(g.push(Buffer.from('\\', 'latin1')).toString('latin1'), open('', 'https://x') + CLOSE)
  // A long OSC 8 held back and ended with BEL in a small chunk.
  const uri = `https://${'a'.repeat(2083 - 8)}`
  const h = new TermFilter()
  assert.equal(h.push(Buffer.from(`${E}]8;id=${'b'.repeat(253)};${uri}`, 'latin1')).length, 0)
  assert.equal(h.push(Buffer.from('\x07', 'latin1')).toString('latin1'), open(`id=${'b'.repeat(253)}`, uri) + CLOSE)
})

test('end() writes nothing after the output, and removes an OSC 8 not ended', () => {
  const f = new TermFilter()
  assert.equal(f.push(Buffer.from(`${open('', 'https://x')}link`, 'latin1')).toString('latin1'), `${open('', 'https://x')}link${CLOSE}`)
  assert.equal(f.end().length, 0)
  assert.equal(f.end().length, 0)
  // An OSC 8 not ended is removed; the link opened before it was ended with
  // the chunk.
  const k = new TermFilter()
  assert.equal(k.push(Buffer.from(`${open('', 'https://x')}l${E}]8;;https://y`, 'latin1')).toString('latin1'), `${open('', 'https://x')}l${CLOSE}`)
  assert.equal(k.end().length, 0)
  assert.equal(k.stats().count, 1)
  for (const rest of [`${E}]`, `${E}]8`, `${E}]8;`, `${E}]8;;https://y${E}`]) {
    const m = new TermFilter()
    assert.equal(m.push(Buffer.from(rest, 'latin1')).length, 0)
    assert.equal(m.end().length, 0)
    assert.equal(m.stats().count, 1, JSON.stringify(rest))
  }
})

test('a link left open is ended with each chunk and started again before the next output', () => {
  const o = open('id=1', 'https://x')
  const f = new TermFilter()
  const push = (c) => f.push(Buffer.from(c, 'latin1')).toString('latin1')
  assert.equal(push(`a${o}b`), `a${o}b${CLOSE}`)
  assert.equal(push('c'), `${o}c${CLOSE}`)
  // Ended by the command in the chunk: nothing added.
  assert.equal(push(`d${CLOSE}e`), `${o}d${CLOSE}e`)
  assert.equal(push('f'), 'f')
  // Started again with the normal form of a link ended with BEL.
  assert.equal(push(`${E}]8;foo=1:id=2;https://y\x07g`), `${open('id=2', 'https://y')}g${CLOSE}`)
  assert.equal(push('h'), `${open('id=2', 'https://y')}h${CLOSE}`)
})

test('a link left open is not started again before an OSC 8', () => {
  const o = open('', 'https://x')
  const f = new TermFilter()
  const push = (c) => f.push(Buffer.from(c, 'latin1')).toString('latin1')
  assert.equal(push(`${o}a`), `${o}a${CLOSE}`)
  // The end of the link first.
  assert.equal(push(`${CLOSE}b`), `${CLOSE}b`)
  assert.equal(push(`${o}a`), `${o}a${CLOSE}`)
  // Another link first.
  assert.equal(push(`${open('', 'https://y')}c`), `${open('', 'https://y')}c${CLOSE}`)
  assert.equal(push('d'), `${open('', 'https://y')}d${CLOSE}`)
  // A removed OSC 8 first: the link is started again before what is written.
  assert.equal(push(`${open('', 'file:///z')}e`), `${open('', 'https://y')}e${CLOSE}`)
})

test('a chunk writing nothing adds nothing, and the link is started again later', () => {
  const o = open('', 'https://x')
  const f = new TermFilter()
  const push = (c) => f.push(Buffer.from(c, 'latin1')).toString('latin1')
  assert.equal(push(`${o}a`), `${o}a${CLOSE}`)
  // All removed.
  assert.equal(push(`${E}]0;title${ST}\x05`), '')
  // Held back: a CSI and a UTF-8 character split between chunks.
  assert.equal(push(`${E}[3`), '')
  assert.equal(push('1m\xe6'), `${o}${E}[31m${CLOSE}`)
  assert.equal(push('\x97'), '')
  assert.equal(push('\xa5'), `${o}\xe6\x97\xa5${CLOSE}`)
  // The end of the link split between chunks: nothing until it is judged.
  assert.equal(push(`${E}]8;`), '')
  assert.equal(push(`;${ST}b`), `${CLOSE}b`)
  assert.equal(f.end().length, 0)
})

test('sgrReplay gives the SGRs passed since the last reset, as they were', () => {
  for (const [s, replay] of [
    ['', ''],
    [`${E}[31m`, `${E}[31m`],
    [`${E}[31m${E}[1m`, `${E}[31m${E}[1m`],
    [`${E}[38:5:1m${E}[4:3m`, `${E}[38:5:1m${E}[4:3m`],
    [`${E}[31m${E}[0m`, ''],
    [`${E}[31m${E}[m${E}[1m`, `${E}[1m`],
    // A reset first: what came before no longer counts.
    [`${E}[31m${E}[0;1m`, `${E}[0;1m`],
    [`${E}[31m${E}[;4m`, `${E}[;4m`],
    // A reset last is kept as it is: replaying it does the same.
    [`${E}[1m${E}[31;0m`, `${E}[1m${E}[31;0m`],
    // Removed sequences do not count.
    [`${E}[31m${E}[?1049h${E}[0`, `${E}[31m`],
  ]) {
    const f = new TermFilter()
    f.push(Buffer.from(s, 'latin1'))
    assert.equal(f.sgrReplay(), replay, JSON.stringify(s))
  }
  // Split between chunks.
  const f = new TermFilter()
  f.push(Buffer.from(`${E}[3`))
  f.push(Buffer.from(`1m`))
  assert.equal(f.sgrReplay(), `${E}[31m`)
})

test('sgrReplay is unknown over 4096 bytes and after ESC 8 / ESC[u, until a reset', () => {
  const f = new TermFilter()
  // chalk closes each attribute and writes no ESC[0m: 10 bytes a time.
  for (let i = 0; i < 409; i++) f.push(Buffer.from(`${E}[31ma${E}[39m`))
  assert.equal(f.sgrReplay(), `${E}[31m${E}[39m`.repeat(409))
  f.push(Buffer.from(`${E}[31ma${E}[39m`))
  assert.equal(f.sgrReplay(), undefined)
  f.push(Buffer.from(`${E}[1m`))
  assert.equal(f.sgrReplay(), undefined)
  f.push(Buffer.from(`${E}[0;32m`))
  assert.equal(f.sgrReplay(), `${E}[0;32m`)
  for (const restore of [`${E}8`, `${E}[u`]) {
    const g = new TermFilter()
    g.push(Buffer.from(`${E}[31m${restore}`))
    assert.equal(g.sgrReplay(), undefined, JSON.stringify(restore))
    g.push(Buffer.from(`${E}[1m`))
    assert.equal(g.sgrReplay(), undefined)
    g.push(Buffer.from(`${E}[m${E}[1m`))
    assert.equal(g.sgrReplay(), `${E}[1m`)
  }
})

test('charsetReplay gives the last G0 passed, unknown after ESC 8 until the next', () => {
  const f = new TermFilter()
  assert.equal(f.charsetReplay(), `${E}(B`)
  f.push(Buffer.from(`${E}(0`))
  assert.equal(f.charsetReplay(), `${E}(0`)
  // G1 is not tracked.
  f.push(Buffer.from(`${E})B`))
  assert.equal(f.charsetReplay(), `${E}(0`)
  f.push(Buffer.from(`${E}(B`))
  assert.equal(f.charsetReplay(), `${E}(B`)
  f.push(Buffer.from(`${E}(0${E}8`))
  assert.equal(f.charsetReplay(), undefined)
  f.push(Buffer.from(`${E}(A`))
  assert.equal(f.charsetReplay(), `${E}(A`)
})

test('sgrChanged and charsetChanged judge as restore does, and reading them changes nothing', () => {
  const f = new TermFilter()
  assert.deepEqual([f.sgrChanged, f.charsetChanged], [false, false])
  f.push(Buffer.from(`${E}[31m${E}(0`))
  assert.deepEqual([f.sgrChanged, f.charsetChanged], [true, true])
  assert.deepEqual([f.sgrChanged, f.charsetChanged], [true, true])
  assert.deepEqual(restored(f), [`${E}[0m${E}(B`, ['sgr', 'charset']])
  f.push(Buffer.from(`${E}[0m${E}(B`))
  assert.deepEqual([f.sgrChanged, f.charsetChanged], [false, false])
  // A failed write: they may be changed, but what the command meant stays.
  f.push(Buffer.from(`${E}[1m`))
  f.taint()
  assert.deepEqual([f.sgrChanged, f.charsetChanged], [true, true])
  assert.deepEqual([f.sgrReplay(), f.charsetReplay()], [`${E}[1m`, `${E}(B`])
})

test('escapeControls escapes the controls but LF, and keeps the rest', () => {
  assert.equal(escapeControls('a\x1b]0;pwned\x07b'), 'a\\x1B]0;pwned\\x07b')
  assert.equal(escapeControls('\x00\t\r\x1f\x7f'), '\\x00\\x09\\x0D\\x1F\\x7F')
  assert.equal(escapeControls('line 1\n  line 2\n'), 'line 1\n  line 2\n')
  assert.equal(escapeControls('\x9b2J \x80 \x9f'), '\\u009B2J \\u0080 \\u009F')
  assert.equal(escapeControls('/a\\x1B/日本語 \xa0~'), '/a\\x1B/日本語 \xa0~')
})

test('escapeConsole passes each method one escaped string, formatted as util.format does', () => {
  const calls = []
  const con = {}
  for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace']) {
    con[m] = function (...args) {
      calls.push({ m, args, self: this })
    }
  }
  escapeConsole(con)
  con.error(`[SandboxDebug] host a${E}[31mb \x9b2J`)
  con.warn('%s:%d %o', `h${E}`, 443, { a: `x${E}y` })
  con.log('line 1\n  line 2', '100%s')
  con.info('i\x07')
  con.debug('d\x7f')
  const err = new Error(`e${E}`)
  con.error('failed:', err)
  con.trace(`t${E}`)
  assert.deepEqual(
    calls.slice(0, 5).map(({ m, args }) => ({ m, args })),
    [
      { m: 'error', args: ['[SandboxDebug] host a\\x1B[31mb \\u009B2J'] },
      // util.inspect shows ESC in a string as \x1B itself.
      { m: 'warn', args: ["h\\x1B:443 { a: 'x\\x1By' }"] },
      { m: 'log', args: ['line 1\n  line 2 100%s'] },
      { m: 'info', args: ['i\\x07'] },
      { m: 'debug', args: ['d\\x7F'] },
    ],
  )
  // The stack, lines and all, in one string.
  assert.equal(calls[5].m, 'error')
  assert.equal(calls[5].args.length, 1)
  assert.ok(calls[5].args[0].startsWith('failed: Error: e\\x1B\n    at '), calls[5].args[0])
  assert.ok(!/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(calls[5].args[0]))
  // The method is called on the console it belongs to.
  assert.ok(calls.slice(0, 6).every(({ self }) => self === con))
  // trace is not replaced.
  assert.deepEqual(calls[6], { m: 'trace', args: [`t${E}`], self: con })
})

test('setConsoleSink gets the escaped line and the fd of each method, and writes only on write()', () => {
  const calls = []
  const con = {}
  for (const m of ['log', 'info', 'debug', 'warn', 'error']) {
    con[m] = (...args) => calls.push({ m, args })
  }
  escapeConsole(con)
  const got = []
  try {
    setConsoleSink((o) => {
      got.push({ fd: o.fd, line: o.line })
      if (o.fd === 2) o.write()
    })
    con.error(`[SandboxDebug] a${E}b`)
    con.warn('%s:%d', 'h', 443)
    con.log('l')
    con.info('i')
    con.debug(`d${E}`)
  } finally {
    setConsoleSink(undefined)
  }
  assert.deepEqual(got, [
    { fd: 2, line: '[SandboxDebug] a\\x1Bb' },
    { fd: 2, line: 'h:443' },
    { fd: 1, line: 'l' },
    { fd: 1, line: 'i' },
    { fd: 1, line: 'd\\x1B' },
  ])
  // Only the lines the sink wrote reached the methods replaced.
  assert.deepEqual(calls, [
    { m: 'error', args: ['[SandboxDebug] a\\x1Bb'] },
    { m: 'warn', args: ['h:443'] },
  ])
  // Without a sink the methods replaced get the lines again.
  con.log('back')
  assert.deepEqual(calls[2], { m: 'log', args: ['back'] })
})

test('escapeNewlines escapes LF only, and escapeControls keeps what it wrote', () => {
  assert.equal(escapeNewlines('/a/x\nsandbox: error: fake\n'), '/a/x\\x0Asandbox: error: fake\\x0A')
  assert.equal(escapeNewlines('/a/\x1b\r\\b'), '/a/\x1b\r\\b')
  assert.equal(escapeControls(`removing ${escapeNewlines('/a/x\n\x1b')}\n`), 'removing /a/x\\x0A\\x1B\n')
})

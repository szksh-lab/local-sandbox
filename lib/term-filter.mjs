// What the command writes to an output pty (no pty mode) goes to the user's
// terminal through this filter. Only text and the control sequences common
// commands use (colors, cursor movement, erasing, auto-wrap) pass; everything
// else is removed. Without the filter the command could make the terminal answer
// (ESC[6n, ESC[c, ESC[21t, DCS $q ...): no keys are relayed then, so the
// answer stays in the terminal's input, and the outer shell reads it once the
// command ends.
//
// OSC 8 (a link) is the only OSC that passes: an http or https link, with
// the parameters and the URI of printable ASCII but space only, written again
// in a normal form (ST at the end, only the id parameter). A link the command
// leaves open at the end of a chunk is ended there and started again before
// what the next chunk writes, so that on the terminal a link is open only
// while a chunk is written: what others write between chunks (the outer
// shell beside a command run with &, after Ctrl-Z, the other output pty) is
// no link. A link split this way may look like two on the terminal.
//
// The filter keeps state across chunks: a sequence or a UTF-8 character split
// between two reads is judged with the rest, and nothing of it is written
// before it is judged. Held back are only bytes that may still pass (a CSI up
// of at most CSI_MAX bytes with its final byte, ESC and one intermediate, a
// UTF-8 character, an OSC 8 up to OSC8_MAX bytes): sequences known to be
// removed are dropped byte by byte, so a huge OSC takes no memory.
// The terminal is expected to decode its input as UTF-8.
//
// The filter also tracks the state of the terminal the passed sequences may
// leave changed: the attributes (SGR), the cursor hidden (ESC[?25l), the G0
// character set (ESC ( 0), and auto-wrap off (ESC[?7l), and a link left open
// on the terminal by a write that failed (part of it, the start of a link
// without its end, may have reached the terminal). Once the command has
// ended, restore() gives the bytes that set them back, so that the outer shell
// does not run with them. The tracking errs on the side of restoring: a state
// is "maybe changed" unless a passed sequence set it back for sure.

import { format } from 'node:util'

const ESC = 0x1b
const CSI_MAX = 256
const SAMPLES = 5
const SAMPLE_BYTES = 32
const REPLACEMENT = [0xef, 0xbf, 0xbd]
// OSC 8: ESC ] 8 ; <params> ; <URI> ST
const OSC8_PREFIX = 4 // ESC ] 8 ;
const OSC8_PARAMS_MAX = 256
const OSC8_URI_MAX = 2083
const OSC8_MAX = OSC8_PREFIX + OSC8_PARAMS_MAX + 1 + OSC8_URI_MAX
const OSC8_URI = /^https?:\/\/./i
const ST = [ESC, 0x5c]
const LINK_END = Buffer.from('\x1b]8;;\x1b\\', 'latin1')
// SGR parameters that reset all the attributes: 0s and ';' only (or none).
const SGR_RESET = /^[0;]*$/
// SGR parameters that start with a reset (ESC[0;31m, ESC[;1m): what came
// before no longer counts.
const SGR_RESET_FIRST = /^0*(;|$)/
// The most bytes of SGRs kept for sgrReplay() (see #sgrSeqs).
const SGR_REPLAY_MAX = 4096
// What restore() writes for each state, in this order.
const RESTORES = [
  ['link', LINK_END.toString('latin1')],
  ['sgr', '\x1b[0m'],
  ['cursor', '\x1b[?25h'],
  ['charset', '\x1b(B'],
  ['autowrap', '\x1b[?7h'],
]

const GROUND = 0
const UTF8 = 1
const ESCAPE = 2
const CHARSET = 3 // ESC ( or ESC )
const ESC_DROP = 4
const CSI = 5
const CSI_DROP = 6
const STRING = 7 // OSC, DCS, APC, PM, SOS
const STRING_ESC = 8
const OSC_HEAD = 9 // ESC ] before 8 ;
const OSC8 = 10
const OSC8_ESC = 11

// The final bytes of the CSIs that pass, with parameters of digits, ';' and
// ':' only.
const CSI_FINALS = new Set(Array.from('mABCDEFGHfdJKX@PLMST', (c) => c.charCodeAt(0)))
const CSI_PLAIN_PARAM = /^[0-9;:]*$/

function csiAllowed(params, final) {
  if (params === '?25' || params === '?7') return final === 0x68 || final === 0x6c // h, l
  if (!CSI_PLAIN_PARAM.test(params)) return false
  if (CSI_FINALS.has(final)) return true
  return params === '' && (final === 0x73 || final === 0x75) // s, u
}

// The C0 controls that pass: BEL, BS, HT, LF, VT, FF, CR.
const passControl = (b) => b >= 0x07 && b <= 0x0d

// For the log: printable ASCII but '\' as it is, the rest as \xNN, so that the
// log written to a terminal does nothing.
export function escapeBytes(bytes) {
  let s = ''
  for (const b of bytes) {
    s += b >= 0x20 && b <= 0x7e && b !== 0x5c ? String.fromCharCode(b) : `\\x${b.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return s
}

// For the messages the launcher writes to the terminal and its log: the
// controls but LF escaped, C0 and DEL as \xNN and C1 as \uNNNN, so that a name
// made in the sandbox cannot send control sequences to the terminal. The rest,
// '\' and printable Unicode included, is kept as it is.
export function escapeControls(s) {
  return s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, (c) => {
    const n = c.charCodeAt(0)
    return n < 0x80 ? `\\x${n.toString(16).toUpperCase().padStart(2, '0')}` : `\\u${n.toString(16).toUpperCase().padStart(4, '0')}`
  })
}

// The console methods srt and its dependencies write with. Not trace, dir,
// table and the rest: nothing in the launcher's process calls them.
const CONSOLE_METHODS = ['log', 'info', 'debug', 'warn', 'error']
// Of them, those Bun writes to stderr with; the others write to stdout.
const STDERR_METHODS = new Set(['warn', 'error'])

// srt runs in the launcher's process and writes to the console (its debug log
// with SRT_DEBUG, for one), which may show names and hosts from the sandbox.
// Each method formats its arguments into one string, escapes its controls
// (escapeControls), and passes it to the method it replaces: the output goes
// where it went, with the colors Bun adds on a terminal, and Bun still writes
// it to a pipe at once (process.stderr.write may hold it, and process.exit
// drops it). Called before srt is imported: node-forge keeps the methods it
// finds when it is loaded.
export function escapeConsole(con) {
  for (const m of CONSOLE_METHODS) {
    const orig = con[m].bind(con)
    const fd = STDERR_METHODS.has(m) ? 2 : 1
    con[m] = (...args) => {
      const line = escapeControls(format(...args))
      if (consoleSink) consoleSink({ fd, line, write: () => orig(line) })
      else orig(line)
    }
  }
}

let consoleSink

// Where the methods replaced by escapeConsole send their output from now on:
// sink({ fd, line, write }) gets the escaped line, the fd the method writes
// to, and write(), which passes the line to the method replaced. undefined
// sends it to that method again. srt keeps the replacing methods, so a sink
// set after srt is imported gets its output too.
export function setConsoleSink(sink) {
  consoleSink = sink
}

// For a path with a name made in the sandbox, put in a message: its LF as
// \x0A, so that the name cannot start a line of its own (a forged
// "sandbox: ..." line). escapeControls keeps LF for the lines of a message,
// and leaves this \x0A as it is.
export function escapeNewlines(s) {
  return s.replaceAll('\n', '\\x0A')
}

export class TermFilter {
  #state = GROUND
  // Bytes held back that may still pass (ESCAPE, CHARSET, CSI, UTF8).
  #pend = []
  // UTF8: continuation bytes still needed, and the range of the next one.
  #need = 0
  #lo = 0x80
  #hi = 0xbf
  // The sequence being removed, for the log (its first SAMPLE_BYTES bytes).
  #sample
  #count = 0
  #samples = []
  #out
  #n = 0
  // The states that may be changed from the defaults (see restore()). link:
  // a link may be open on the terminal. Only a failed write sets it (see
  // taint()): push() ends a link left open with each chunk.
  #changed = { link: false, sgr: false, cursor: false, charset: false, autowrap: false }
  // For Ctrl-Z (suspend-modes.mjs): whether the last ?7 passed was ESC[?7l
  // (auto-wrap off) and the last ?25 ESC[?25l (cursor hidden), and how many
  // ?7 and ?25 passed, so that a caller can tell whether the command wrote
  // one since it looked. Unlike #changed, only these sequences count.
  #wrapOff = false
  #wrapSeq = 0
  #cursorHidden = false
  #cursorSeq = 0
  // For Ctrl-Z too: what the command meant the attributes and G0 to be, to
  // write them again on fg. The SGRs passed since the last reset, in order
  // and as they were (their params): applied to the defaults, they give the
  // attributes. Not interpreted, so nothing is missed. Unknown (undefined)
  // after ESC 8 / ESC[u, or once they are over SGR_REPLAY_MAX bytes, until
  // the next reset. #g0 is the x of the last ESC ( x, unknown after ESC 8.
  #sgrSeqs = []
  #sgrBytes = 0
  #sgrUnknown = false
  #g0 = 0x42 // B
  #g0Unknown = false
  // OSC8: the index in #pend of the ';' after the params, or -1.
  #paramsEnd = -1
  // A link passed and not ended yet by the command.
  #linkOpen = false
  // The bytes that started the open link, in the normal form.
  #linkStart
  // The open link was ended at the end of the last chunk: start it again
  // before the next byte written.
  #reopen = false

  // The bytes to write to the terminal for `buf` (possibly none).
  push(buf) {
    // What is held back from the last chunk (a CSI, or an OSC 8 ended with
    // BEL and written with ST) may be written with this one, and so may the
    // start of a link left open and the end of it.
    this.#out = Buffer.allocUnsafe(buf.length * 3 + Math.max(CSI_MAX, OSC8_MAX + 1) + 4 + OSC8_MAX + 2 + LINK_END.length)
    this.#n = 0
    for (let i = 0; i < buf.length; i++) this.#byte(buf[i])
    // A link open on the terminal now: end it with this chunk. Not when it
    // waits to be started again (nothing was written in this chunk).
    if (this.#linkOpen && !this.#reopen) {
      this.#put(LINK_END)
      this.#reopen = true
      this.#changed.link = false
    }
    const out = this.#out.subarray(0, this.#n)
    this.#out = undefined
    return out
  }

  // The command has ended: what is held back is removed. Returns the bytes
  // to write after the output: none, as push() ends a link left open with
  // each chunk. Safe to call twice.
  end() {
    if (this.#state === STRING || this.#state === STRING_ESC || this.#state === ESC_DROP || this.#state === CSI_DROP) this.#dropEnd()
    else if (this.#pend.length > 0) this.#dropPend()
    this.#pend = []
    this.#state = GROUND
    this.#linkOpen = false
    this.#linkStart = undefined
    this.#reopen = false
    return Buffer.alloc(0)
  }

  // A write of what push() returned failed: part of it may have reached the
  // terminal, and a sequence in it that set a state back (or ended a link)
  // may not. Every state may be changed, and a link may be open.
  taint() {
    for (const k of Object.keys(this.#changed)) this.#changed[k] = true
  }

  // The bytes that set back the states that may be changed, and their names
  // (link, sgr, cursor, charset, autowrap). The states count as the defaults
  // afterwards: a second call returns nothing.
  restore() {
    const restored = RESTORES.filter(([k]) => this.#changed[k])
    for (const k of Object.keys(this.#changed)) this.#changed[k] = false
    return { bytes: Buffer.from(restored.map(([, b]) => b).join(''), 'latin1'), restored: restored.map(([k]) => k) }
  }

  // ESC 8 and ESC[u restore what ESC 7 / ESC[s saved: the attributes, the
  // character sets and auto-wrap with the cursor position (DECSC). What was
  // saved is not tracked.
  #restoredCursor() {
    this.#changed.sgr = true
    this.#changed.charset = true
    this.#changed.autowrap = true
    this.#sgrSeqs = []
    this.#sgrBytes = 0
    this.#sgrUnknown = true
    this.#g0Unknown = true
  }

  // An SGR passed: kept for sgrReplay().
  #trackSgr(params) {
    if (SGR_RESET.test(params)) {
      this.#sgrSeqs = []
      this.#sgrBytes = 0
      this.#sgrUnknown = false
      return
    }
    if (SGR_RESET_FIRST.test(params)) {
      this.#sgrSeqs = []
      this.#sgrBytes = 0
      this.#sgrUnknown = false
    } else if (this.#sgrUnknown) return
    const bytes = params.length + 3 // ESC [ m
    if (this.#sgrBytes + bytes > SGR_REPLAY_MAX) {
      this.#sgrSeqs = []
      this.#sgrBytes = 0
      this.#sgrUnknown = true
      return
    }
    this.#sgrSeqs.push(params)
    this.#sgrBytes += bytes
  }

  // Whether the attributes (SGR) and G0 may be changed from the defaults,
  // as restore() judges, without counting them as set back.
  get sgrChanged() {
    return this.#changed.sgr
  }

  get charsetChanged() {
    return this.#changed.charset
  }

  // The bytes that set the attributes as the command meant them, written
  // after ESC[0m: the SGRs passed since the last reset ('' if none).
  // undefined when unknown.
  sgrReplay() {
    if (this.#sgrUnknown) return undefined
    return this.#sgrSeqs.map((p) => `\x1b[${p}m`).join('')
  }

  // The bytes that set G0 as the command meant it (ESC ( B too). undefined
  // when unknown.
  charsetReplay() {
    if (this.#g0Unknown) return undefined
    return `\x1b(${String.fromCharCode(this.#g0)}`
  }

  // Whether the last ?7 passed turned auto-wrap off, and the last ?25 hid
  // the cursor (for Ctrl-Z, see suspend-modes.mjs).
  get autoWrapOff() {
    return this.#wrapOff
  }

  get cursorHidden() {
    return this.#cursorHidden
  }

  // How many ?7 / ?25 passed so far.
  get wrapSeq() {
    return this.#wrapSeq
  }

  get cursorSeq() {
    return this.#cursorSeq
  }

  // How many sequences (or single bytes) were removed or replaced, and the
  // first of them escaped for the log.
  stats() {
    return { count: this.#count, samples: this.#samples.map(escapeBytes) }
  }

  #emit(b) {
    if (this.#reopen) {
      this.#reopen = false
      this.#put(this.#linkStart)
    }
    this.#out[this.#n++] = b
  }

  // Write without starting the link again.
  #put(bytes) {
    for (const b of bytes) this.#out[this.#n++] = b
  }

  #emitAll(bytes) {
    for (const b of bytes) this.#emit(b)
  }

  #dropStart(bytes) {
    this.#sample = bytes.slice(0, SAMPLE_BYTES)
  }

  #dropByte(b) {
    if (this.#sample.length < SAMPLE_BYTES) this.#sample.push(b)
  }

  #dropEnd() {
    if (this.#samples.length < SAMPLES) this.#samples.push(this.#sample)
    this.#count++
    this.#sample = undefined
  }

  // Remove what is held back as one sequence.
  #dropPend() {
    this.#dropStart(this.#pend)
    this.#dropEnd()
    this.#pend = []
  }

  #byte(b) {
    switch (this.#state) {
      case GROUND:
        return this.#ground(b)
      case UTF8:
        return this.#utf8(b)
      case ESCAPE:
        return this.#escape(b)
      case CHARSET:
        return this.#charset(b)
      case ESC_DROP:
        return this.#escDrop(b)
      case CSI:
        return this.#csi(b)
      case CSI_DROP:
        return this.#csiDrop(b)
      case STRING:
        return this.#string(b)
      case STRING_ESC:
        return this.#stringEsc(b)
      case OSC_HEAD:
        return this.#oscHead(b)
      case OSC8:
        return this.#osc8(b)
      case OSC8_ESC:
        return this.#osc8Esc(b)
    }
  }

  #ground(b) {
    if ((b >= 0x20 && b <= 0x7e) || passControl(b)) return this.#emit(b)
    if (b === ESC) {
      this.#pend = [b]
      this.#state = ESCAPE
      return
    }
    if (b < 0x80) {
      // Other C0 controls and DEL.
      this.#dropStart([b])
      return this.#dropEnd()
    }
    // A UTF-8 lead byte (Unicode Table 3-7), or an invalid byte.
    let need = 0
    let lo = 0x80
    let hi = 0xbf
    if (b >= 0xc2 && b <= 0xdf) need = 1
    else if (b === 0xe0) [need, lo] = [2, 0xa0]
    else if (b === 0xed) [need, hi] = [2, 0x9f]
    else if (b >= 0xe1 && b <= 0xef) need = 2
    else if (b === 0xf0) [need, lo] = [3, 0x90]
    else if (b >= 0xf1 && b <= 0xf3) need = 3
    else if (b === 0xf4) [need, hi] = [3, 0x8f]
    if (need === 0) return this.#replace([b])
    this.#pend = [b]
    this.#need = need
    this.#lo = lo
    this.#hi = hi
    this.#state = UTF8
  }

  // An invalid UTF-8 sequence (a maximal subpart) becomes one U+FFFD.
  #replace(bytes) {
    this.#emitAll(REPLACEMENT)
    this.#dropStart(bytes)
    this.#dropEnd()
  }

  #utf8(b) {
    if (b < this.#lo || b > this.#hi) {
      const pend = this.#pend
      this.#pend = []
      this.#state = GROUND
      this.#replace(pend)
      return this.#ground(b)
    }
    this.#pend.push(b)
    this.#lo = 0x80
    this.#hi = 0xbf
    if (--this.#need > 0) return
    const pend = this.#pend
    this.#pend = []
    this.#state = GROUND
    // C1 controls (U+0080-U+009F): C2 80 - C2 9F.
    if (pend.length === 2 && pend[0] === 0xc2 && pend[1] <= 0x9f) {
      this.#dropStart(pend)
      return this.#dropEnd()
    }
    this.#emitAll(pend)
  }

  #escape(b) {
    if (b === 0x5b) {
      // [
      this.#pend.push(b)
      this.#state = CSI
      return
    }
    if (b === 0x5d) {
      // ]: OSC. Held back until it is known whether it is OSC 8.
      this.#pend.push(b)
      this.#state = OSC_HEAD
      return
    }
    if (b === 0x50 || b === 0x5f || b === 0x5e || b === 0x58) {
      // P _ ^ X: DCS, APC, PM, SOS
      this.#dropStart([...this.#pend, b])
      this.#pend = []
      this.#state = STRING
      return
    }
    if (b === 0x28 || b === 0x29) {
      // ( )
      this.#pend.push(b)
      this.#state = CHARSET
      return
    }
    if (b >= 0x20 && b <= 0x2f) {
      this.#dropStart([...this.#pend, b])
      this.#pend = []
      this.#state = ESC_DROP
      return
    }
    if (b === 0x37 || b === 0x38 || b === 0x4d) {
      // 7 8 M
      if (b === 0x38) this.#restoredCursor()
      this.#emitAll(this.#pend)
      this.#emit(b)
      this.#pend = []
      this.#state = GROUND
      return
    }
    if (b >= 0x30 && b <= 0x7e) {
      this.#pend.push(b)
      this.#dropPend()
      this.#state = GROUND
      return
    }
    // ESC alone: removed. Another ESC starts a new sequence.
    this.#dropPend()
    this.#state = GROUND
    this.#ground(b)
  }

  #charset(b) {
    if (b >= 0x30 && b <= 0x7e) {
      // G0 (ESC ( x): B is ASCII. G1 (ESC ) x) is not used: SO is removed.
      if (this.#pend[1] === 0x28) {
        this.#changed.charset = b !== 0x42
        this.#g0 = b
        this.#g0Unknown = false
      }
      this.#emitAll(this.#pend)
      this.#emit(b)
      this.#pend = []
      this.#state = GROUND
      return
    }
    if (b >= 0x20 && b <= 0x2f) {
      this.#dropStart([...this.#pend, b])
      this.#pend = []
      this.#state = ESC_DROP
      return
    }
    this.#dropPend()
    this.#state = GROUND
    this.#ground(b)
  }

  #escDrop(b) {
    if (b >= 0x20 && b <= 0x7e) {
      this.#dropByte(b)
      if (b >= 0x30) {
        this.#dropEnd()
        this.#state = GROUND
      }
      return
    }
    // ESC and intermediates only.
    this.#dropEnd()
    this.#state = GROUND
    this.#ground(b)
  }

  #csi(b) {
    if (b >= 0x30 && b <= 0x3f) {
      this.#pend.push(b)
      // With the final byte still to come, the CSI would be longer.
      if (this.#pend.length >= CSI_MAX) {
        this.#dropStart(this.#pend)
        this.#pend = []
        this.#state = CSI_DROP
      }
      return
    }
    if (b >= 0x20 && b <= 0x2f) {
      // No CSI with intermediates passes.
      this.#dropStart([...this.#pend, b])
      this.#pend = []
      this.#state = CSI_DROP
      return
    }
    if (b >= 0x40 && b <= 0x7e) {
      const pend = this.#pend
      this.#pend = []
      this.#state = GROUND
      const params = String.fromCharCode(...pend.slice(2))
      if (csiAllowed(params, b)) {
        this.#track(params, b)
        this.#emitAll(pend)
        this.#emit(b)
        return
      }
      this.#dropStart([...pend, b])
      return this.#dropEnd()
    }
    // A byte that cannot be in a CSI: the CSI so far is removed, and the byte
    // judged again (an ESC starts a new sequence).
    this.#dropPend()
    this.#state = GROUND
    this.#ground(b)
  }

  // A CSI that passes may change a state.
  #track(params, final) {
    if (final === 0x6d) {
      // m
      this.#changed.sgr = !SGR_RESET.test(params)
      this.#trackSgr(params)
    } else if (params === '?25') {
      this.#changed.cursor = final === 0x6c // l
      this.#cursorHidden = this.#changed.cursor
      this.#cursorSeq++
    } else if (params === '?7') {
      this.#changed.autowrap = final === 0x6c
      this.#wrapOff = this.#changed.autowrap
      this.#wrapSeq++
    }
    else if (params === '' && final === 0x75) this.#restoredCursor() // u
  }

  #csiDrop(b) {
    if (b >= 0x20 && b <= 0x7e) {
      this.#dropByte(b)
      if (b >= 0x40) {
        this.#dropEnd()
        this.#state = GROUND
      }
      return
    }
    this.#dropEnd()
    this.#state = GROUND
    this.#ground(b)
  }

  #string(b) {
    this.#dropByte(b)
    if (b === 0x07 || b === 0x18 || b === 0x1a) {
      this.#dropEnd()
      this.#state = GROUND
      return
    }
    if (b === ESC) this.#state = STRING_ESC
  }

  #stringEsc(b) {
    if (b === 0x5c) {
      // ESC \ (ST)
      this.#dropByte(b)
      this.#dropEnd()
      this.#state = GROUND
      return
    }
    // The ESC ends the string and starts a new sequence. It is already in
    // the sample of the string.
    this.#dropEnd()
    this.#pend = [ESC]
    this.#state = ESCAPE
    this.#escape(b)
  }
  // ESC ] (and 8): another OSC is removed as before.
  #oscHead(b) {
    if (this.#pend.length === 2 && b === 0x38) {
      // 8
      this.#pend.push(b)
      return
    }
    if (this.#pend.length === 3 && b === 0x3b) {
      // ;
      this.#pend.push(b)
      this.#paramsEnd = -1
      this.#state = OSC8
      return
    }
    this.#toString(b)
  }

  // Removed as a string from here on: what is held back is its start.
  #toString(b) {
    this.#dropStart(this.#pend)
    this.#pend = []
    this.#state = STRING
    this.#string(b)
  }

  #osc8(b) {
    if (b === 0x07) {
      this.#state = GROUND
      return this.#osc8End([b])
    }
    if (b === ESC) {
      this.#state = OSC8_ESC
      return
    }
    if (b < 0x21 || b > 0x7e) return this.#toString(b)
    if (b === 0x3b && this.#paramsEnd < 0) this.#paramsEnd = this.#pend.length
    this.#pend.push(b)
    const tooLong =
      this.#paramsEnd < 0 ? this.#pend.length - OSC8_PREFIX > OSC8_PARAMS_MAX : this.#pend.length - this.#paramsEnd - 1 > OSC8_URI_MAX
    if (tooLong) {
      this.#dropStart(this.#pend)
      this.#pend = []
      this.#state = STRING
    }
  }

  #osc8Esc(b) {
    if (b === 0x5c) {
      // ESC \ (ST)
      this.#state = GROUND
      return this.#osc8End(ST)
    }
    // The ESC ends the OSC 8, which is removed, and starts a new sequence.
    this.#dropStart([...this.#pend, ESC])
    this.#dropEnd()
    this.#pend = [ESC]
    this.#state = ESCAPE
    this.#escape(b)
  }

  // The OSC 8 in #pend has ended with `end` (BEL or ST): write it in the
  // normal form, or remove it.
  #osc8End(end) {
    const pend = this.#pend
    this.#pend = []
    const link = this.#paramsEnd < 0 ? undefined : this.#link(pend)
    if (link === undefined) {
      this.#dropStart([...pend, ...end])
      return this.#dropEnd()
    }
    // A link waiting to be started again is ended or replaced by this one.
    this.#reopen = false
    this.#emitAll(link)
  }

  // The bytes to write for an OSC 8 (ESC ] 8 ; params ; URI), or undefined
  // to remove it. Its bytes are printable ASCII but space.
  #link(pend) {
    const uri = String.fromCharCode(...pend.slice(this.#paramsEnd + 1))
    if (uri === '') {
      this.#linkOpen = false
      this.#linkStart = undefined
      // What #link() returns is always written.
      this.#changed.link = false
      return LINK_END
    }
    if (!OSC8_URI.test(uri)) return undefined
    const params = String.fromCharCode(...pend.slice(OSC8_PREFIX, this.#paramsEnd))
    const id = params.split(':').find((p) => p.startsWith('id=') && p.length > 3) ?? ''
    this.#linkOpen = true
    this.#linkStart = Buffer.from(`\x1b]8;${id};${uri}\x1b\\`, 'latin1')
    return this.#linkStart
  }
}

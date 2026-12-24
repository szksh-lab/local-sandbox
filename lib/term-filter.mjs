// What the command writes to an output pty (no pty mode) goes to the user's
// terminal through this filter. Only text and the control sequences common
// commands use (colors, cursor movement, erasing, auto-wrap) pass; everything
// else is removed. Without the filter the command could make the terminal answer
// (ESC[6n, ESC[c, ESC[21t, DCS $q ...): no keys are relayed then, so the
// answer stays in the terminal's input, and the outer shell reads it once the
// command ends.
//
// The filter keeps state across chunks: a sequence or a UTF-8 character split
// between two reads is judged with the rest, and nothing of it is written
// before it is judged. Held back are only bytes that may still pass (a CSI up
// of at most CSI_MAX bytes with its final byte, ESC and one intermediate, a UTF-8 character): sequences
// known to be removed are dropped byte by byte, so a huge OSC takes no memory.
// The terminal is expected to decode its input as UTF-8.

const ESC = 0x1b
const CSI_MAX = 256
const SAMPLES = 5
const SAMPLE_BYTES = 32
const REPLACEMENT = [0xef, 0xbf, 0xbd]

const GROUND = 0
const UTF8 = 1
const ESCAPE = 2
const CHARSET = 3 // ESC ( or ESC )
const ESC_DROP = 4
const CSI = 5
const CSI_DROP = 6
const STRING = 7 // OSC, DCS, APC, PM, SOS
const STRING_ESC = 8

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
  // Whether the last ?7 passed was ESC[?7l (auto-wrap off).
  #wrapOff = false

  // The bytes to write to the terminal for `buf` (possibly none).
  push(buf) {
    this.#out = Buffer.allocUnsafe(buf.length * 3 + CSI_MAX + 4)
    this.#n = 0
    for (let i = 0; i < buf.length; i++) this.#byte(buf[i])
    const out = this.#out.subarray(0, this.#n)
    this.#out = undefined
    return out
  }

  // The command has ended: what is held back is removed. Safe to call twice.
  end() {
    if (this.#state === STRING || this.#state === STRING_ESC || this.#state === ESC_DROP || this.#state === CSI_DROP) this.#dropEnd()
    else if (this.#pend.length > 0) this.#dropPend()
    this.#pend = []
    this.#state = GROUND
  }

  // Whether the command turned auto-wrap off (ESC[?7l) and did not turn it
  // back on: the launcher then turns it on once the command has ended, so
  // that the outer shell does not run with it off.
  get autoWrapOff() {
    return this.#wrapOff
  }

  // How many sequences (or single bytes) were removed or replaced, and the
  // first of them escaped for the log.
  stats() {
    return { count: this.#count, samples: this.#samples.map(escapeBytes) }
  }

  #emit(b) {
    this.#out[this.#n++] = b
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
    if (b === 0x5d || b === 0x50 || b === 0x5f || b === 0x5e || b === 0x58) {
      // ] P _ ^ X: OSC, DCS, APC, PM, SOS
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
        if (params === '?7') this.#wrapOff = b === 0x6c // l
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
}

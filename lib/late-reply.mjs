// Counting the queries a terminal answers with a status report, for the
// check the launcher makes in pty mode before it hands the terminal back
// (when the command ends or stops): it writes CAN and DSR 5 (`ESC [ 5 n`),
// and reads and drops the terminal's input until the answers have caught up
// with the queries written. The terminal answers in the order it got them, so
// the answers to what the command wrote come before the answer to the
// launcher's query, and are dropped too.
//
// The queries the command wrote are counted on the generous side: one
// counted too many only makes the check wait until its time limit, but one
// missed would make it stop at the command's own answer and let the answers
// after it reach the outer shell.

export const CAN = 0x18
const SUB = 0x1a
const ESC = 0x1b
const C1_LEAD = 0xc2
const C1_CSI = 0x9b
// What the launcher writes: CAN ends a string or sequence the command left
// open (OSC, DCS, ...), so that the query is not swallowed by it.
export const CONFIRM_QUERY = Buffer.from([CAN, ESC, 0x5b, 0x35, 0x6e])

// A parameter above this may wrap around to 5 in a terminal that keeps it in
// a 16 or 32 bit integer.
const PARAM_MAX = 65535

const GROUND = 0
const ESCAPE = 1
const LEAD = 2 // C2 in the ground: C2 9B is U+009B, a CSI
const CSI = 3
const CSI_LEAD = 4 // C2 inside a CSI

// Counts the CSIs ending with `n` that have a parameter 5 (or above
// PARAM_MAX), in what is written to the terminal. A CSI starts with `ESC [`
// or U+009B (C2 9B). Control characters other than CAN, SUB and ESC between
// ESC and `[` are skipped, as terminals execute them there; so are the bytes
// inside a CSI that are none of parameter, intermediate and final bytes. A CSI
// cut by CAN, SUB, ESC or U+009B counts if a parameter 5 was seen.
export class DsrQueryCounter {
  #state = GROUND
  #param = 0
  #hasDigit = false
  #hit = false

  // Returns how many such CSIs `buf` completes.
  push(buf) {
    let n = 0
    for (const b of buf) n += this.#byte(b)
    return n
  }

  #byte(b) {
    switch (this.#state) {
      case GROUND:
        return this.#ground(b)
      case LEAD:
        if (b === C1_CSI) {
          this.#startCsi()
          return 0
        }
        this.#state = GROUND
        return this.#ground(b)
      case ESCAPE:
        if (b === 0x5b) {
          this.#startCsi()
          return 0
        }
        if (b === CAN || b === SUB) {
          this.#state = GROUND
          return 0
        }
        if (b === ESC) return 0
        // Executed (C0) or ignored (DEL) inside the escape.
        if (b < 0x20 || b === 0x7f) return 0
        this.#state = GROUND
        return this.#ground(b)
      case CSI_LEAD:
        if (b === C1_CSI) {
          const n = this.#cut()
          this.#startCsi()
          return n
        }
        // The C2 was skipped as any other byte inside the CSI.
        this.#state = CSI
        return this.#csi(b)
      default:
        return this.#csi(b)
    }
  }

  #ground(b) {
    if (b === ESC) this.#state = ESCAPE
    else if (b === C1_LEAD) this.#state = LEAD
    return 0
  }

  #startCsi() {
    this.#state = CSI
    this.#param = 0
    this.#hasDigit = false
    this.#hit = false
  }

  // The end of a parameter.
  #endParam() {
    if (this.#hasDigit && (this.#param === 5 || this.#param > PARAM_MAX)) this.#hit = true
    this.#param = 0
    this.#hasDigit = false
  }

  // The CSI is cut by CAN, SUB, ESC or U+009B.
  #cut() {
    this.#endParam()
    return this.#hit ? 1 : 0
  }

  #csi(b) {
    if (b >= 0x30 && b <= 0x39) {
      // Capped above PARAM_MAX: only whether it is 5 or above matters.
      if (this.#param <= PARAM_MAX) this.#param = this.#param * 10 + (b - 0x30)
      this.#hasDigit = true
      return 0
    }
    if (b >= 0x3a && b <= 0x3f) {
      // `:` and `;` separate the parameters; `<`, `=`, `>` and `?` are
      // private markers. Either way the number so far ends.
      this.#endParam()
      return 0
    }
    if (b >= 0x20 && b <= 0x2f) {
      this.#endParam()
      return 0
    }
    if (b >= 0x40 && b <= 0x7e) {
      this.#endParam()
      this.#state = GROUND
      return b === 0x6e && this.#hit ? 1 : 0
    }
    if (b === CAN || b === SUB) {
      const n = this.#cut()
      this.#state = GROUND
      return n
    }
    if (b === ESC) {
      const n = this.#cut()
      this.#state = ESCAPE
      return n
    }
    if (b === C1_LEAD) {
      this.#state = CSI_LEAD
      return 0
    }
    // Other C0 controls, DEL and bytes from 0x80: skipped.
    return 0
  }
}

// Counts the status reports `ESC [ 0 n` and `ESC [ 3 n` in the terminal's
// input. 8-bit forms (9B 0 n, C2 9B 0 n) are not counted: a terminal that
// sends back a title with U+009B in it could fake one.
export class DsrReplyCounter {
  // 0: nothing, 1: ESC, 2: ESC [, 3: ESC [ 0 or ESC [ 3
  #state = 0

  push(buf) {
    let n = 0
    for (const b of buf) {
      if (this.#state === 1 && b === 0x5b) this.#state = 2
      else if (this.#state === 2 && (b === 0x30 || b === 0x33)) this.#state = 3
      else if (this.#state === 3 && b === 0x6e) {
        n++
        this.#state = 0
      } else this.#state = b === ESC ? 1 : 0
    }
    return n
  }
}

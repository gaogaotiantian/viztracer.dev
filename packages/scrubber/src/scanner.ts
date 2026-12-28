// Incremental, byte-level JSON scanner/rewriter (PLAN §15.2). Never builds a whole-file string or value tree.
//
// - Input arrives as arbitrary `Uint8Array` chunks (tokens and multi-byte UTF-8 sequences may be split anywhere).
// - Accepts VizTracer's non-standard literals `NaN`, `Infinity`, `-Infinity`; numbers are never converted for
//   output (the raw bytes flow through), so int64 values survive bit-for-bit.
// - In copy mode every byte is re-emitted verbatim except: string tokens the handler replaces (decoded, rewritten,
//   re-encoded with correct JSON escaping), and container contents the handler asks to drop.
// - Hot path is allocation-free: object keys and short string values go through an interning cache keyed by a
//   rolling hash, so repeated `"pid"`, `"ts"`, event names, ... are never re-decoded.

import { ScrubberError } from "./errors";

export const LIT_TRUE = 1;
export const LIT_FALSE = 2;
export const LIT_NULL = 3;
export const LIT_NAN = 4;
export const LIT_INF = 5;
export const LIT_NINF = 6;

export const WANT_NONE = 0;
export const WANT_DECODED = 1;
export const WANT_RAW = 2;

export interface ScanHandler {
  attach(scanner: JsonScanner): void;
  /** A container opened (`scanner.depth` already counts it). Return true to drop its contents (copy mode). */
  onOpen(isObject: boolean): boolean;
  /** A container closes (`scanner.depth` still counts it). */
  onClose(isObject: boolean): void;
  /** Object key. Return a replacement (decoded) key to rewrite it, or null to keep the original bytes. */
  onKey(key: string, id: number): string | null;
  /** Called at the start of every string *value*: how much of it does the handler want? */
  wantString(): number;
  /** Completed string value (decoded for WANT_DECODED, `raw` bytes for WANT_RAW). Return a replacement or null. */
  onString(value: string | null, raw: Uint8Array | null): string | null;
  wantNumber(): boolean;
  onNumber(value: number): void;
  onLiteral(code: number): void;
}

const ST_TOP = 0;
const ST_AFTER_TOP = 1;
const ST_KEY_OR_CLOSE = 2;
const ST_KEY = 3;
const ST_COLON = 4;
const ST_VALUE = 5;
const ST_ARR_VALUE_OR_CLOSE = 6;
const ST_COMMA_OR_CLOSE = 7;

const MAX_DEPTH = 256;
const MAX_STRING_BYTES = 128 * 1024 * 1024;
const INTERN_MAX_LEN = 512;
const INTERN_MAX_ENTRIES = 100_000;
const REPLACEMENT_CACHE_MAX = 50_000;

/** Characters that may occur in a bare token (number or literal). */
const BARE = new Uint8Array(256);
for (let c = 48; c <= 57; c++) BARE[c] = 1;
for (let c = 65; c <= 90; c++) BARE[c] = 1;
for (let c = 97; c <= 122; c++) BARE[c] = 1;
BARE[43] = 1;
BARE[45] = 1;
BARE[46] = 1;

const STRING_ESCAPES = new Uint8Array(256);
for (const c of [34, 47, 92, 98, 102, 110, 114, 116]) STRING_ESCAPES[c] = 1;

const LITERALS: [number, Uint8Array][] = [
  [LIT_TRUE, new TextEncoder().encode("true")],
  [LIT_FALSE, new TextEncoder().encode("false")],
  [LIT_NULL, new TextEncoder().encode("null")],
  [LIT_NAN, new TextEncoder().encode("NaN")],
  [LIT_INF, new TextEncoder().encode("Infinity")],
  [LIT_NINF, new TextEncoder().encode("-Infinity")],
];

interface InternEntry {
  bytes: Uint8Array;
  str: string;
  id: number;
}

const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }); // U+FEFF inside a string is content
const encoder = new TextEncoder();
const BOM = [0xef, 0xbb, 0xbf];
const QUOTE = new Uint8Array([34]);

export function unescapeJsonString(s: string): string {
  let out = "";
  let last = 0;
  for (let i = s.indexOf("\\"); i >= 0; i = s.indexOf("\\", last)) {
    out += s.slice(last, i);
    const c = s.charCodeAt(i + 1);
    last = i + 2;
    switch (c) {
      case 34:
        out += '"';
        break;
      case 92:
        out += "\\";
        break;
      case 47:
        out += "/";
        break;
      case 98:
        out += "\b";
        break;
      case 102:
        out += "\f";
        break;
      case 110:
        out += "\n";
        break;
      case 114:
        out += "\r";
        break;
      case 116:
        out += "\t";
        break;
      case 117: {
        const hex = s.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex))
          throw new ScrubberError("INVALID_TRACE_JSON", "Invalid \\u escape.");
        out += String.fromCharCode(Number.parseInt(hex, 16));
        last = i + 6;
        break;
      }
      default:
        throw new ScrubberError("INVALID_TRACE_JSON", "Invalid string escape.");
    }
  }
  return out + s.slice(last);
}

function utf8ByteLengthOfJsonContent(raw: Uint8Array): number {
  // Byte length of the decoded string without decoding it (used for source-code size accounting).
  let n = 0;
  for (let i = 0; i < raw.length; ) {
    if (raw[i] !== 92) {
      n++;
      i++;
      continue;
    }
    if (raw[i + 1] === 117) {
      const cp = Number.parseInt(decoder.decode(raw.subarray(i + 2, i + 6)), 16);
      n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp >= 0xd800 && cp <= 0xdfff ? 2 : 3;
      i += 6;
    } else {
      n++;
      i += 2;
    }
  }
  return n;
}

export { utf8ByteLengthOfJsonContent };

export class JsonScanner {
  // ---- structural state (read by handlers) ----
  depth = 0;
  readonly isObj = new Uint8Array(MAX_DEPTH + 2);
  readonly ids = new Int32Array(MAX_DEPTH + 2);
  readonly keys: string[] = new Array<string>(MAX_DEPTH + 2).fill("");
  /** Index of the array element currently being read (valid for arrays). */
  readonly idx = new Int32Array(MAX_DEPTH + 2);
  /** Total bytes fed so far. */
  bytesIn = 0;
  private chunkBase = 0;
  private bomLen = 0;

  private st = ST_TOP;
  private dropping = false;
  private dropDepth = 0;

  // string state
  private strKind = 0; // 0 none, 1 key, 2 value
  private strMode = WANT_NONE;
  private strCapture = false;
  private strOpen = -1;
  private strSpan = false;
  private strEsc = 0; // 0: none, 5: escape character, 1–4: remaining Unicode hex digits
  private strHasEsc = false;
  private acc = new Uint8Array(256);
  private accLen = 0;

  // bare token state
  private inBare = false;
  private readonly bare = new Uint8Array(48);
  private bareLen = 0;

  // output (copy mode)
  private out: Uint8Array = new Uint8Array(0);
  private outLen = 0;
  private copyFrom = 0;
  private readonly replacementCache = new Map<string, Uint8Array>();

  // interning
  private readonly intern = new Map<number, InternEntry>();
  private readonly known = new Map<string, number>();
  private curStr = "";
  private curId = 0;

  constructor(
    private readonly handler: ScanHandler,
    readonly copy: boolean,
    knownKeys: readonly string[] = [],
  ) {
    knownKeys.forEach((k, i) => {
      this.known.set(k, i + 1);
      const bytes = encoder.encode(k);
      this.intern.set(hashBytes(bytes, 0, bytes.length), { bytes, str: k, id: i + 1 });
    });
    handler.attach(this);
  }

  /** Feed one chunk. In copy mode returns the rewritten bytes for it (fresh buffer, safe to hand off). */
  process(buf: Uint8Array): Uint8Array {
    const n = buf.length;
    this.chunkBase = this.bytesIn;
    this.bytesIn += n;
    if (this.copy) {
      this.out = new Uint8Array(n + 64);
      this.outLen = 0;
    }
    this.copyFrom = 0;
    let i = 0;

    if (this.inBare) {
      let j = 0;
      while (j < n && BARE[buf[j] as number] === 1) j++;
      this.appendBare(buf, 0, j);
      if (j === n) return this.endChunk(buf, n);
      this.inBare = false;
      this.finishBare(this.bare, 0, this.bareLen);
      i = j;
    }
    if (this.strKind !== 0) {
      i = this.scanString(buf, 0, n);
      if (this.strKind !== 0) return this.endChunk(buf, n);
    }

    while (i < n) {
      const c = buf[i] as number;
      if (c === 34) {
        i = this.beginString(buf, i, n);
        continue;
      }
      if (c === 44) {
        // ,
        if (this.st !== ST_COMMA_OR_CLOSE) this.fail(i, "unexpected ','");
        this.st = this.isObj[this.depth] === 1 ? ST_KEY : ST_VALUE;
        i++;
        continue;
      }
      if (c === 58) {
        if (this.st !== ST_COLON) this.fail(i, "unexpected ':'");
        this.st = ST_VALUE;
        i++;
        continue;
      }
      if (BARE[c] === 1) {
        let j = i + 1;
        while (j < n && BARE[buf[j] as number] === 1) j++;
        if (j === n) {
          this.checkValueAllowed(i);
          this.bareLen = 0;
          this.appendBare(buf, i, j);
          this.inBare = true;
          i = j;
          break;
        }
        this.finishBare(buf, i, j);
        i = j;
        continue;
      }
      if (c === 32 || c === 10 || c === 13 || c === 9) {
        i++;
        continue;
      }
      if (c === 123 || c === 91) {
        this.open(c === 123, i);
        i++;
        if (this.copy && this.dropping && this.dropDepth === this.depth) {
          // Contents are dropped: emit through the opening bracket now, resume at the matching close.
          this.flush(buf, i);
        }
        continue;
      }
      if (c === 125 || c === 93) {
        this.close(c === 125, i);
        i++;
        continue;
      }
      if (this.st === ST_TOP && c === BOM[this.bomLen] && this.bomLen === this.chunkBase + i) {
        // Leading UTF-8 byte order mark: skipped, and left out of the output.
        this.bomLen++;
        i++;
        this.copyFrom = i;
        continue;
      }
      this.fail(i, `unexpected byte 0x${c.toString(16)}`);
    }
    return this.endChunk(buf, n);
  }

  /** Validate that the document is complete. */
  finish(): void {
    if (this.inBare || this.strKind !== 0 || this.depth !== 0 || this.st !== ST_AFTER_TOP) {
      throw new ScrubberError("INVALID_TRACE_JSON", "Trace JSON is truncated or incomplete.");
    }
  }

  // ------------------------------------------------------------------------------------------------------------
  // output helpers
  // ------------------------------------------------------------------------------------------------------------

  private endChunk(buf: Uint8Array, n: number): Uint8Array {
    if (!this.copy) return buf;
    if (!this.dropping) {
      const limit = this.strKind !== 0 && this.strCapture && this.strOpen >= 0 ? this.strOpen : n;
      if (limit > this.copyFrom) this.writeRange(buf, this.copyFrom, limit);
    }
    this.strOpen = -1;
    return this.out.subarray(0, this.outLen);
  }

  /** Emit `[copyFrom, upTo)` and advance. */
  private flush(buf: Uint8Array, upTo: number): void {
    if (upTo > this.copyFrom) this.writeRange(buf, this.copyFrom, upTo);
    this.copyFrom = upTo;
  }

  private ensure(extra: number): void {
    const need = this.outLen + extra;
    if (need <= this.out.length) return;
    const next = new Uint8Array(Math.max(need, this.out.length * 2));
    next.set(this.out.subarray(0, this.outLen));
    this.out = next;
  }

  private writeRange(buf: Uint8Array, a: number, b: number): void {
    this.ensure(b - a);
    this.out.set(buf.subarray(a, b), this.outLen);
    this.outLen += b - a;
  }

  private writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.out.set(bytes, this.outLen);
    this.outLen += bytes.length;
  }

  private encodeReplacement(s: string): Uint8Array {
    let enc = this.replacementCache.get(s);
    if (enc === undefined) {
      enc = encoder.encode(JSON.stringify(s));
      if (this.replacementCache.size < REPLACEMENT_CACHE_MAX) this.replacementCache.set(s, enc);
    }
    return enc;
  }

  // ------------------------------------------------------------------------------------------------------------
  // structure
  // ------------------------------------------------------------------------------------------------------------

  private fail(pos: number, msg: string): never {
    throw new ScrubberError("INVALID_TRACE_JSON", `Invalid JSON near byte ${this.chunkBase + pos}: ${msg}.`);
  }

  private checkValueAllowed(pos: number): void {
    if (this.st !== ST_VALUE && this.st !== ST_ARR_VALUE_OR_CLOSE) this.fail(pos, "unexpected value");
  }

  private valueDone(): void {
    const d = this.depth;
    if (d === 0) {
      this.st = ST_AFTER_TOP;
      return;
    }
    if (this.isObj[d] === 0) this.idx[d] = (this.idx[d] as number) + 1;
    this.st = ST_COMMA_OR_CLOSE;
  }

  private open(isObject: boolean, pos: number): void {
    if (this.st === ST_TOP) {
      if (this.bomLen % BOM.length !== 0) this.fail(pos, "incomplete byte order mark");
      if (!isObject) throw new ScrubberError("INVALID_TRACE_JSON", "Trace JSON must be an object.");
    } else {
      this.checkValueAllowed(pos);
    }
    const d = this.depth + 1;
    if (d > MAX_DEPTH) throw new ScrubberError("INVALID_TRACE_JSON", "Trace JSON is nested too deeply.");
    this.depth = d;
    this.isObj[d] = isObject ? 1 : 0;
    this.ids[d] = 0;
    this.keys[d] = "";
    this.idx[d] = 0;
    this.st = isObject ? ST_KEY_OR_CLOSE : ST_ARR_VALUE_OR_CLOSE;
    if (this.dropping) return;
    if (this.handler.onOpen(isObject) && this.copy) {
      this.dropping = true;
      this.dropDepth = d;
    }
  }

  private close(isObject: boolean, pos: number): void {
    const d = this.depth;
    if (d === 0 || (this.isObj[d] === 1) !== isObject) this.fail(pos, "mismatched bracket");
    if (isObject) {
      if (this.st !== ST_KEY_OR_CLOSE && this.st !== ST_COMMA_OR_CLOSE) this.fail(pos, "unexpected '}'");
    } else if (this.st !== ST_ARR_VALUE_OR_CLOSE && this.st !== ST_COMMA_OR_CLOSE) {
      this.fail(pos, "unexpected ']'");
    }
    if (this.dropping) {
      if (this.dropDepth === d) {
        this.dropping = false;
        this.copyFrom = pos; // resume verbatim copy at the closing bracket
        this.handler.onClose(isObject);
      }
    } else {
      this.handler.onClose(isObject);
    }
    this.depth = d - 1;
    this.valueDone();
  }

  // ------------------------------------------------------------------------------------------------------------
  // strings
  // ------------------------------------------------------------------------------------------------------------

  private beginString(buf: Uint8Array, quotePos: number, n: number): number {
    const st = this.st;
    if (st === ST_KEY || st === ST_KEY_OR_CLOSE) {
      this.strKind = 1;
      this.strMode = WANT_NONE;
      this.strCapture = !this.dropping;
    } else if (st === ST_VALUE || st === ST_ARR_VALUE_OR_CLOSE) {
      this.strKind = 2;
      if (this.dropping) {
        this.strMode = WANT_NONE;
        this.strCapture = false;
      } else {
        this.strMode = this.handler.wantString();
        this.strCapture = this.strMode !== WANT_NONE;
      }
    } else {
      this.fail(quotePos, "unexpected string");
    }
    this.strOpen = quotePos;
    this.strSpan = false;
    this.strEsc = 0;
    this.strHasEsc = false;
    this.accLen = 0;
    return this.scanString(buf, quotePos + 1, n);
  }

  /** Scan string content starting at `cs`. Returns the next index; `strKind` stays non-zero if the chunk ended. */
  private scanString(buf: Uint8Array, cs: number, n: number): number {
    let j = this.strEsc === 0 ? cs : this.scanEscape(buf, cs, n);
    while (j < n) {
      const c = buf[j] as number;
      if (c === 34) break;
      if (c < 32) this.fail(j, "unescaped control character in string");
      if (c === 92) {
        this.strHasEsc = true;
        this.strEsc = 5;
        j = this.scanEscape(buf, j + 1, n);
      } else {
        j++;
      }
    }
    if (j >= n) {
      // chunk ended inside the string
      if (this.strCapture) {
        this.accAppend(buf, cs, n);
        if (this.copy && !this.dropping) {
          const upTo = this.strOpen >= 0 ? this.strOpen : this.copyFrom;
          if (upTo > this.copyFrom) this.writeRange(buf, this.copyFrom, upTo);
        }
        this.copyFrom = n;
        this.strOpen = -1;
        this.strSpan = true;
      }
      return n;
    }
    // closing quote at j
    const kind = this.strKind;
    let view: Uint8Array | null = null;
    if (this.strCapture) {
      if (this.strSpan) {
        this.accAppend(buf, cs, j);
        view = this.acc.subarray(0, this.accLen);
      } else {
        view = buf.subarray(cs, j);
      }
    }
    this.strKind = 0;
    let replacement: string | null = null;
    if (kind === 1) {
      if (view !== null) replacement = this.completeKey(view);
      this.st = ST_COLON;
    } else {
      if (view !== null) replacement = this.completeValueString(view);
      this.valueDone();
    }
    if (this.copy && !this.dropping) {
      if (replacement !== null) {
        if (this.strOpen >= 0) this.flush(buf, this.strOpen);
        this.writeBytes(this.encodeReplacement(replacement));
        this.copyFrom = j + 1;
      } else if (this.strSpan) {
        this.writeBytes(QUOTE);
        this.writeBytes(view as Uint8Array);
        this.writeBytes(QUOTE);
        this.copyFrom = j + 1;
      }
    } else if (this.strSpan) {
      this.copyFrom = j + 1;
    }
    this.strOpen = -1;
    this.strSpan = false;
    return j + 1;
  }

  /** Validate an escape, carrying any incomplete Unicode sequence into the next chunk. */
  private scanEscape(buf: Uint8Array, start: number, n: number): number {
    let j = start;
    while (j < n && this.strEsc !== 0) {
      const c = buf[j] as number;
      if (this.strEsc === 5) {
        // A Unicode escape needs four hex digits.
        if (c === 117) this.strEsc = 4;
        else if (STRING_ESCAPES[c] === 1) this.strEsc = 0;
        else this.fail(j, "invalid string escape");
      } else {
        const lower = c | 32;
        if (!((c >= 48 && c <= 57) || (lower >= 97 && lower <= 102))) this.fail(j, "invalid Unicode escape");
        this.strEsc--;
      }
      j++;
    }
    return j;
  }

  private accAppend(buf: Uint8Array, a: number, b: number): void {
    const len = b - a;
    if (this.accLen + len > this.acc.length) {
      if (this.accLen + len > MAX_STRING_BYTES) {
        throw new ScrubberError("INVALID_TRACE_JSON", "A JSON string in the trace is too large.");
      }
      const next = new Uint8Array(Math.max(this.accLen + len, this.acc.length * 2));
      next.set(this.acc.subarray(0, this.accLen));
      this.acc = next;
    }
    this.acc.set(buf.subarray(a, b), this.accLen);
    this.accLen += len;
  }

  private completeKey(view: Uint8Array): string | null {
    this.decode(view, this.strHasEsc);
    const d = this.depth;
    this.keys[d] = this.curStr;
    this.ids[d] = this.curId;
    return this.handler.onKey(this.curStr, this.curId);
  }

  private completeValueString(view: Uint8Array): string | null {
    if (this.strMode === WANT_RAW) return this.handler.onString(null, view);
    this.decode(view, this.strHasEsc);
    return this.handler.onString(this.curStr, null);
  }

  /** Decode into `curStr`/`curId`, via the interning cache when possible. */
  private decode(view: Uint8Array, hasEsc: boolean): void {
    if (hasEsc) {
      this.curStr = unescapeJsonString(decoder.decode(view));
      this.curId = this.known.get(this.curStr) ?? 0;
      return;
    }
    const len = view.length;
    if (len > INTERN_MAX_LEN) {
      this.curStr = decoder.decode(view);
      this.curId = this.known.get(this.curStr) ?? 0;
      return;
    }
    const h = hashBytes(view, 0, len);
    const e = this.intern.get(h);
    if (e !== undefined) {
      const b = e.bytes;
      if (b.length === len) {
        let k = 0;
        while (k < len && b[k] === view[k]) k++;
        if (k === len) {
          this.curStr = e.str;
          this.curId = e.id;
          return;
        }
      }
      this.curStr = decoder.decode(view);
      this.curId = this.known.get(this.curStr) ?? 0;
      return;
    }
    const str = decoder.decode(view);
    const id = this.known.get(str) ?? 0;
    this.curStr = str;
    this.curId = id;
    if (this.intern.size < INTERN_MAX_ENTRIES) this.intern.set(h, { bytes: view.slice(), str, id });
  }

  // ------------------------------------------------------------------------------------------------------------
  // numbers & literals
  // ------------------------------------------------------------------------------------------------------------

  private appendBare(buf: Uint8Array, a: number, b: number): void {
    if (this.bareLen + (b - a) > this.bare.length) {
      throw new ScrubberError("INVALID_TRACE_JSON", "Invalid number or literal in trace JSON.");
    }
    this.bare.set(buf.subarray(a, b), this.bareLen);
    this.bareLen += b - a;
  }

  private finishBare(buf: Uint8Array, s: number, e: number): void {
    this.checkValueAllowed(s);
    const c = buf[s] as number;
    if ((c >= 48 && c <= 57) || (c === 45 && e - s > 1 && (buf[s + 1] as number) !== 73)) {
      if (!isValidNumber(buf, s, e)) this.fail(s, "invalid number");
      if (!this.dropping && this.handler.wantNumber()) this.handler.onNumber(parseNumber(buf, s, e));
    } else {
      const code = matchLiteral(buf, s, e);
      if (code === 0) this.fail(s, "invalid literal");
      if (!this.dropping) this.handler.onLiteral(code);
    }
    this.valueDone();
  }
}

function hashBytes(b: Uint8Array, s: number, e: number): number {
  let h = 5381;
  for (let i = s; i < e; i++) h = (Math.imul(h, 33) + (b[i] as number)) | 0;
  return (h ^ (e - s)) | 0;
}

function isValidNumber(b: Uint8Array, s: number, e: number): boolean {
  let i = s;
  if (b[i] === 45) i++;
  const c = b[i];
  if (c === 48) i++;
  else if (c !== undefined && c >= 49 && c <= 57) {
    i++;
    while (i < e && (b[i] as number) >= 48 && (b[i] as number) <= 57) i++;
  } else return false;
  if (i < e && b[i] === 46) {
    i++;
    const st = i;
    while (i < e && (b[i] as number) >= 48 && (b[i] as number) <= 57) i++;
    if (i === st) return false;
  }
  if (i < e && (b[i] === 101 || b[i] === 69)) {
    i++;
    if (i < e && (b[i] === 43 || b[i] === 45)) i++;
    const st = i;
    while (i < e && (b[i] as number) >= 48 && (b[i] as number) <= 57) i++;
    if (i === st) return false;
  }
  return i === e;
}

const POW10 = [1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15];

/** Parse an already validated JSON number token (stats only; output never uses this). */
function parseNumber(b: Uint8Array, s: number, e: number): number {
  let i = s;
  let neg = false;
  if (b[i] === 45) {
    neg = true;
    i++;
  }
  let m = 0;
  let digits = 0;
  let frac = 0;
  let seenDot = false;
  for (; i < e; i++) {
    const c = b[i] as number;
    if (c === 46) {
      seenDot = true;
    } else if (c >= 48 && c <= 57) {
      m = m * 10 + (c - 48);
      digits++;
      if (seenDot) frac++;
    } else {
      // exponent: rare, take the slow exact path
      return Number(decoder.decode(b.subarray(s, e)));
    }
  }
  if (digits > 15) return Number(decoder.decode(b.subarray(s, e)));
  const v = frac === 0 ? m : m / (POW10[frac] as number);
  return neg ? -v : v;
}

function matchLiteral(b: Uint8Array, s: number, e: number): number {
  const len = e - s;
  for (const [code, lit] of LITERALS) {
    if (lit.length !== len) continue;
    let k = 0;
    while (k < len && lit[k] === b[s + k]) k++;
    if (k === len) return code;
  }
  return 0;
}

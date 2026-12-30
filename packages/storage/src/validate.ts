// Cheap server-side sanity check of an uploaded gzip trace (PLAN §13.2A step 3).
//
// The official clients (web uploader, VizTracer CLI) validate a trace before they send it. The server therefore
// does not decompress the upload. It looks at three things, none of which costs more than the first few KiB:
//
//   1. the gzip magic number;
//   2. the opening of the decompressed data: `{` … `"traceEvents"` within `prefixBytes`, from decompressing only
//      the first `HEAD_BYTES` of the body;
//   3. the uncompressed size that the gzip trailer declares (ISIZE, the last four bytes), against the raw-size ceiling.
//
// What this does not do: verify the rest of the gzip data, or measure the real decompressed size. ISIZE is whatever
// the client wrote there (and is the size modulo 2^32, of the last member only), so the raw-size cap holds for
// honest clients only. That is the intent: stored bytes are bounded by the exact compressed size, and a trace that
// is larger than it claims, or broken, only fails to open in the browser of whoever opens it.
import { ApiError, MAX_DECOMPRESSED_BYTES_V1 } from "@vt/contracts";

export interface TraceValidatorOptions {
  /** Raw-size ceiling (the same for every tier), never above `MAX_DECOMPRESSED_BYTES_V1`. Compared with ISIZE. */
  maxDecompressedBytes?: number;
  /** How many decompressed bytes may be inspected for the opening `{` + `"traceEvents"`. Default 4096. */
  prefixBytes?: number;
}

export interface TraceValidationResult {
  /** Uncompressed size in bytes as declared by the gzip trailer (ISIZE). Not measured: do not bill or limit by it. */
  rawBytes: number;
}

export interface TraceInspector {
  /** Hand over the next chunk of the body. Throws `INVALID_GZIP` if the body does not start with the gzip magic. */
  push(chunk: Uint8Array): void;
  /**
   * Settles as soon as the opening of the trace has been judged, which for a body longer than `HEAD_BYTES` is long
   * before the body ends. Rejects with `INVALID_GZIP` or `INVALID_TRACE_JSON`. Never an unhandled rejection.
   */
  readonly early: Promise<void>;
  /**
   * Call once the whole body has been pushed. Resolves iff all three checks pass; rejects with `ApiError`
   * (`INVALID_GZIP` | `INVALID_TRACE_JSON` | `DECOMPRESSION_LIMIT_EXCEEDED`).
   */
  end(): Promise<TraceValidationResult>;
  /** Stop early and release the decompressor. `end()` and `early` then reject with `reason`. */
  cancel(reason: unknown): void;
}

/**
 * How much of the compressed body is decompressed for the prefix check. A gzip file with an ordinary header yields
 * about `prefixBytes` of output from this much input even when it is stored uncompressed, and a real trace has
 * `"traceEvents"` in its first bytes. (A file whose gzip header alone fills the head, with a multi-KiB name or
 * comment field, is refused; see `UNDECIDED_GRACE_MS`.)
 *
 * It is also what bounds memory: workerd's `DecompressionStream` inflates a write at once whether or not anything
 * reads the output, and deflate expands at most about 1032 times. A crafted head can therefore produce ~4 MiB of
 * output (a normal trace: some tens of KiB), held until the verdict a read or two later; depending on the runtime
 * version the buffer it grows into may briefly be a few times that.
 */
export const HEAD_BYTES = 4096;

/**
 * A body longer than `HEAD_BYTES` whose head inflates to less than `prefixBytes` without a verdict is not a real
 * trace (it needs, for example, a multi-KiB gzip header). The decompressor cannot say "no more output for now", so
 * such a body is refused once it has ended and this much more time has passed without a verdict.
 */
const UNDECIDED_GRACE_MS = 1000;

/** Smallest possible gzip file: 10-byte header, 2-byte empty deflate stream, CRC32, ISIZE. */
const MIN_GZIP_BYTES = 20;

type PrefixVerdict = "ok" | "bad" | "undecided";

function judgePrefix(prefix: Uint8Array): PrefixVerdict {
  // `stream: true` holds back a multi-byte sequence (such as the BOM) that the prefix so far ends in the middle of,
  // instead of decoding it to U+FFFD. The BOM is kept by default; strip explicitly below.
  let text = new TextDecoder("utf-8").decode(prefix, { stream: true });
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const trimmed = text.trimStart();
  if (trimmed === "") return "undecided";
  if (!trimmed.startsWith("{")) return "bad";
  return trimmed.includes('"traceEvents"') ? "ok" : "undecided";
}

const notGzip = () => new ApiError("INVALID_GZIP", "Body is not gzip data");
const brokenGzip = () => new ApiError("INVALID_GZIP", "Body is not valid gzip data");
const invalidTrace = () =>
  new ApiError("INVALID_TRACE_JSON", 'Trace must be a JSON object containing "traceEvents"');
const ignore = () => {};

export function createTraceInspector(opts: TraceValidatorOptions = {}): TraceInspector {
  const max = Math.min(opts.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES_V1, MAX_DECOMPRESSED_BYTES_V1);
  const prefixLimit = opts.prefixBytes ?? 4096;

  const head = new Uint8Array(HEAD_BYTES);
  let headLength = 0;
  let total = 0;
  /** The last four bytes pushed so far, oldest first. */
  const tail = new Uint8Array(4);

  let cancelled = false;
  let cancelReason: unknown;
  let stopReading: ((reason: unknown) => void) | undefined;
  let prefixCheck: Promise<void> | undefined;
  let settleEarly: { resolve(): void; reject(err: unknown): void } | undefined;
  const early = new Promise<void>((resolve, reject) => {
    settleEarly = { resolve, reject };
  });
  early.catch(ignore);

  /**
   * Inflate the collected head and judge the opening of its output. `whole` means the head is the entire body: the
   * stream is then closed and read to its end, so a small file is verified completely (≤ `HEAD_BYTES` of input).
   */
  const checkPrefix = async (whole: boolean): Promise<void> => {
    const inflate = new DecompressionStream("gzip");
    const feeder = inflate.writable.getWriter();
    const output = inflate.readable.getReader();
    stopReading = (reason) => {
      output.cancel(reason).catch(ignore);
      feeder.abort(reason).catch(ignore);
    };
    // One write, not awaited: a decompression error in it surfaces on the read below, before any output. A longer
    // body is deliberately not closed: closing an incomplete stream errors it, and the error can overtake output
    // that has not been read yet.
    feeder.write(head.subarray(0, headLength)).catch(ignore);
    if (whole) feeder.close().catch(ignore);

    const prefix = new Uint8Array(prefixLimit);
    let have = 0;
    let verdict: PrefixVerdict = "undecided";
    try {
      for (;;) {
        const { done, value } = await output.read();
        if (cancelled) throw cancelReason;
        if (done) break;
        if (verdict === "undecided") {
          const take = Math.min(value.byteLength, prefixLimit - have);
          prefix.set(value.subarray(0, take), have);
          have += take;
          verdict = judgePrefix(prefix.subarray(0, have));
          if (verdict === "undecided" && have >= prefixLimit) verdict = "bad";
        }
        if (!whole && verdict !== "undecided") break;
      }
    } catch (err) {
      if (cancelled) throw cancelReason;
      throw err instanceof ApiError ? err : brokenGzip();
    } finally {
      stopReading(undefined);
    }
    if (verdict !== "ok") throw invalidTrace();
  };

  const startPrefixCheck = (whole: boolean): Promise<void> => {
    const running = checkPrefix(whole);
    running.then(settleEarly?.resolve, settleEarly?.reject);
    return running;
  };

  const cancel = (reason: unknown) => {
    if (cancelled) return;
    cancelled = true;
    cancelReason = reason;
    stopReading?.(reason);
    settleEarly?.reject(reason);
  };

  return {
    early,
    cancel,
    push(chunk) {
      for (let i = 0; i < chunk.byteLength && total + i < 2; i++) {
        if (chunk[i] !== (total + i === 0 ? 0x1f : 0x8b)) throw notGzip();
      }
      total += chunk.byteLength;
      if (chunk.byteLength >= 4) {
        tail.set(chunk.subarray(chunk.byteLength - 4));
      } else if (chunk.byteLength > 0) {
        tail.copyWithin(0, chunk.byteLength);
        tail.set(chunk, 4 - chunk.byteLength);
      }
      if (prefixCheck === undefined && !cancelled) {
        const take = Math.min(chunk.byteLength, HEAD_BYTES - headLength);
        head.set(chunk.subarray(0, take), headLength);
        headLength += take;
        // Only once there is more body than the head holds: a body of at most HEAD_BYTES is checked whole in end().
        if (total > HEAD_BYTES) prefixCheck = startPrefixCheck(false);
      }
    },
    async end() {
      if (cancelled) throw cancelReason;
      if (total < MIN_GZIP_BYTES) {
        const tooShort = total < 2 ? notGzip() : brokenGzip();
        settleEarly?.reject(tooShort);
        throw tooShort;
      }
      if (prefixCheck === undefined) {
        prefixCheck = startPrefixCheck(true);
        await prefixCheck;
      } else {
        const grace = setTimeout(() => cancel(invalidTrace()), UNDECIDED_GRACE_MS);
        try {
          await prefixCheck;
        } finally {
          clearTimeout(grace);
        }
      }
      const rawBytes = new DataView(tail.buffer).getUint32(0, true);
      if (rawBytes > max) {
        throw new ApiError(
          "DECOMPRESSION_LIMIT_EXCEEDED",
          `This trace is larger than the ${max / (1024 * 1024)} MB limit for uncompressed traces.`,
        );
      }
      return { rawBytes };
    },
  };
}

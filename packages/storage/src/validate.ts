// Streaming gzip trace validation (PLAN §13.2A step 3). Holds the 4 KiB prefix plus, at most, what one
// `FEED_SLICE_BYTES` slice of the body decompresses to.
import { ApiError, MAX_DECOMPRESSED_BYTES_V1 } from "@vt/contracts";

export interface TraceValidatorOptions {
  /** Tier raw upload limit, bounded by the absolute `MAX_DECOMPRESSED_BYTES_V1` safety ceiling. */
  maxDecompressedBytes?: number;
  /** How many decompressed bytes may be inspected for the opening `{` + `"traceEvents"`. Default 4096. */
  prefixBytes?: number;
}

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

export interface TraceValidationResult {
  /** Total decompressed size in bytes. */
  rawBytes: number;
}

export interface TraceGzipValidator {
  /**
   * Consume `stream` fully. Resolves (with the measured decompressed size) iff it is valid gzip, decompresses within the cap and the opening ≤ prefixBytes
   * look like `{ … "traceEvents" …`. Rejects with `ApiError` (`INVALID_GZIP` | `INVALID_TRACE_JSON` |
   * `DECOMPRESSION_LIMIT_EXCEEDED`) at the earliest point the failure is known, cancelling `stream`.
   * `signal` aborts early (the stream is cancelled and the abort reason is thrown).
   */
  validate(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<TraceValidationResult>;
}

/**
 * Compressed bytes handed to the decompressor at a time. workerd's `DecompressionStream` applies no backpressure:
 * a write inflates its whole input at once and settles whether or not anything reads the output, which then waits
 * inside the stream. Deflate expands at most about 1032 times, so one slice can put at most ~4 MiB there, and
 * `validate` lets the reader take all of it before writing the next slice.
 *
 * This is a mitigation, not a guarantee: the stream does not expose how much output it holds, so "the reader took
 * all of it" is inferred from timing (see `outputDrained`). If a runtime change breaks that inference the result is
 * the old behaviour (output piling up), never a wrong verdict.
 */
const FEED_SLICE_BYTES = 4096;

const notGzip = () => new ApiError("INVALID_GZIP", "Body is not gzip data");
const nextTimerTick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function createTraceGzipValidator(opts: TraceValidatorOptions = {}): TraceGzipValidator {
  const max = Math.min(opts.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES_V1, MAX_DECOMPRESSED_BYTES_V1);
  const prefixLimit = opts.prefixBytes ?? 4096;

  return {
    async validate(stream, signal) {
      const source = stream.getReader();
      const inflate = new DecompressionStream("gzip");
      const feeder = inflate.writable.getWriter();
      const output = inflate.readable.getReader();

      // The first failure wins and stops both loops; whatever the other loop then throws is ignored.
      let failed = false;
      let failure: unknown;
      let aborted = false;
      const fail = (err: unknown) => {
        if (failed) return;
        failed = true;
        failure = err;
        source.cancel(err).catch(() => {});
        feeder.abort(err).catch(() => {});
        output.cancel(err).catch(() => {});
      };
      const onAbort = () => {
        aborted = !failed;
        fail(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();

      let rawBytes = 0;
      let reads = 0;
      const prefixCheck: { verdict: PrefixVerdict } = { verdict: "undecided" };
      /** Read the decompressed output to its end: size cap, then the prefix check on the opening bytes. */
      const consume = async () => {
        const prefix = new Uint8Array(prefixLimit);
        let have = 0;
        for (;;) {
          const { done, value } = await output.read();
          if (done) return;
          reads++;
          rawBytes += value.byteLength;
          if (rawBytes > max) {
            throw new ApiError(
              "DECOMPRESSION_LIMIT_EXCEEDED",
              `This trace is larger than the ${max / (1024 * 1024)} MB limit for uncompressed traces.`,
            );
          }
          if (prefixCheck.verdict === "undecided") {
            const take = Math.min(value.byteLength, prefixLimit - have);
            prefix.set(value.subarray(0, take), have);
            have += take;
            prefixCheck.verdict = judgePrefix(prefix.subarray(0, have));
            if (prefixCheck.verdict === "undecided" && have >= prefixLimit) prefixCheck.verdict = "bad";
            if (prefixCheck.verdict === "bad") throw invalidTrace();
          }
        }
      };
      /** Resolves once `consume` has taken everything the decompressor has produced so far. */
      const outputDrained = async () => {
        // Buffered output is delivered one read per event-loop turn, ahead of timers. So a timer tick during
        // which no read completed means nothing is left to read until the next write.
        for (;;) {
          const before = reads;
          await nextTimerTick();
          if (failed || reads === before) return;
        }
      };
      /** Feed the compressed body: gzip magic on the first two bytes, then slice by slice at the reader's pace. */
      const feed = async () => {
        let seen = 0;
        for (;;) {
          const { done, value } = await source.read();
          if (failed) return;
          if (done) break;
          for (let i = 0; i < value.byteLength && seen < 2; i++, seen++) {
            if (value[i] !== (seen === 0 ? 0x1f : 0x8b)) throw notGzip();
          }
          for (let offset = 0; offset < value.byteLength; offset += FEED_SLICE_BYTES) {
            await feeder.write(value.subarray(offset, offset + FEED_SLICE_BYTES));
            await outputDrained();
            if (failed) return;
          }
        }
        if (seen < 2) throw notGzip();
        await feeder.close();
      };

      const consuming = consume().catch(fail);
      const feeding = feed().catch(fail);
      await Promise.all([consuming, feeding]);
      signal?.removeEventListener("abort", onAbort);

      // An abort that arrives after this validation already failed does not replace its verdict.
      if (aborted) throw failure;
      if (failed) {
        throw failure instanceof ApiError
          ? failure
          : new ApiError("INVALID_GZIP", "Body is not valid gzip data");
      }
      if (prefixCheck.verdict !== "ok") throw invalidTrace();
      return { rawBytes };
    },
  };
}

function invalidTrace(): ApiError {
  return new ApiError("INVALID_TRACE_JSON", 'Trace must be a JSON object containing "traceEvents"');
}

export function validateGzipTraceStream(
  stream: ReadableStream<Uint8Array>,
  opts: TraceValidatorOptions = {},
): Promise<TraceValidationResult> {
  return createTraceGzipValidator(opts).validate(stream);
}

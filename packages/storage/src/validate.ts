// Streaming gzip trace validation (PLAN §13.2A step 3, branch A). Never buffers more than the 4 KiB prefix.
import { ApiError, MAX_DECOMPRESSED_BYTES_V1 } from "@vt/contracts";

export interface TraceValidatorOptions {
  /** Tier raw upload limit, bounded by the absolute `MAX_DECOMPRESSED_BYTES_V1` safety ceiling. */
  maxDecompressedBytes?: number;
  /** How many decompressed bytes may be inspected for the opening `{` + `"traceEvents"`. Default 4096. */
  prefixBytes?: number;
}

/** Passes bytes through, failing with `DECOMPRESSION_LIMIT_EXCEEDED` as soon as the running total exceeds `max`. */
export class ByteLimitTransformStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(max: number) {
    let total = 0;
    super({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > max) {
          throw new ApiError(
            "DECOMPRESSION_LIMIT_EXCEEDED",
            `This trace is larger than the ${max / (1024 * 1024)} MB limit for uncompressed traces.`,
          );
        }
        controller.enqueue(chunk);
      },
    });
  }
}

/** Fails with `INVALID_GZIP` unless the stream starts with the gzip magic `0x1f 0x8b` (checked on the first bytes). */
function gzipMagicCheck(): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;
  let first = -1;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      for (let i = 0; i < chunk.byteLength && seen < 2; i++, seen++) {
        const b = chunk[i];
        if (seen === 0) first = b ?? -1;
        else if (first !== 0x1f || b !== 0x8b) throw new ApiError("INVALID_GZIP", "Body is not gzip data");
      }
      if (seen === 1 && chunk.byteLength > 0 && first !== 0x1f) {
        throw new ApiError("INVALID_GZIP", "Body is not gzip data");
      }
      controller.enqueue(chunk);
    },
    flush() {
      if (seen < 2) throw new ApiError("INVALID_GZIP", "Body is not gzip data");
    },
  });
}

type PrefixVerdict = "ok" | "bad" | "undecided";

function judgePrefix(prefix: Uint8Array): PrefixVerdict {
  let text = new TextDecoder("utf-8").decode(prefix); // BOM is kept by default; strip explicitly below
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const trimmed = text.trimStart();
  if (trimmed === "") return "undecided";
  if (!trimmed.startsWith("{")) return "bad";
  return trimmed.includes('"traceEvents"') ? "ok" : "undecided";
}

export interface TraceGzipValidator {
  /**
   * Consume `stream` fully. Resolves iff it is valid gzip, decompresses within the cap and the opening ≤ prefixBytes
   * look like `{ … "traceEvents" …`. Rejects with `ApiError` (`INVALID_GZIP` | `INVALID_TRACE_JSON` |
   * `DECOMPRESSION_LIMIT_EXCEEDED`) at the earliest point the failure is known, cancelling `stream`.
   * `signal` aborts early (the stream is cancelled and the abort reason is thrown).
   */
  validate(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<void>;
}

export function createTraceGzipValidator(opts: TraceValidatorOptions = {}): TraceGzipValidator {
  const max = Math.min(opts.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES_V1, MAX_DECOMPRESSED_BYTES_V1);
  const prefixLimit = opts.prefixBytes ?? 4096;

  return {
    async validate(stream, signal) {
      const out = stream
        .pipeThrough(gzipMagicCheck())
        .pipeThrough(new DecompressionStream("gzip"))
        .pipeThrough(new ByteLimitTransformStream(max));
      const reader = out.getReader();
      const onAbort = () => {
        reader.cancel(signal?.reason).catch(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const prefix = new Uint8Array(prefixLimit);
      let have = 0;
      let verdict: PrefixVerdict = "undecided";
      try {
        for (;;) {
          if (signal?.aborted) throw signal.reason;
          const { done, value } = await reader.read();
          if (done) break;
          if (verdict === "undecided") {
            const take = Math.min(value.byteLength, prefixLimit - have);
            prefix.set(value.subarray(0, take), have);
            have += take;
            verdict = judgePrefix(prefix.subarray(0, have));
            if (verdict === "undecided" && have >= prefixLimit) verdict = "bad";
            if (verdict === "bad") throw invalidTrace();
          }
        }
      } catch (err) {
        reader.cancel(err).catch(() => {});
        if (signal?.aborted) throw signal.reason;
        throw err instanceof ApiError ? err : new ApiError("INVALID_GZIP", "Body is not valid gzip data");
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      if (signal?.aborted) throw signal.reason;
      if (verdict !== "ok") throw invalidTrace();
    },
  };
}

function invalidTrace(): ApiError {
  return new ApiError("INVALID_TRACE_JSON", 'Trace must be a JSON object containing "traceEvents"');
}

export function validateGzipTraceStream(
  stream: ReadableStream<Uint8Array>,
  opts: TraceValidatorOptions = {},
): Promise<void> {
  return createTraceGzipValidator(opts).validate(stream);
}

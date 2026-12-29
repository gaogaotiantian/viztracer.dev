// Streaming validated upload to R2 (PLAN §13.2A step 3, reworked per §14.7 "Upload stream rework").
//
//                    ┌─▶ gate ─▶ gzip magic → DecompressionStream → byte cap → "traceEvents" prefix check
// body ─▶ one loop ──┤
//                    └─▶ FixedLengthStream(contentLength) ─▶ bucket.put(key, { sha256 })
//
// The loop reads one chunk, writes it to both sides and waits for both writes before reading the next one. Neither
// writable buffers: a write to the FixedLengthStream settles when R2 has taken the chunk, and a write to the gate
// (an identity TransformStream whose readable side holds nothing) settles when the validator has pulled it. The
// validator pulls the next chunk only after the decompressed output of the previous one has been read (see
// validate.ts). So the request body is read at the pace of the slower side and memory stays at a few chunks in
// flight, whatever the body size and however slow R2, decompression or the client is. (The earlier `tee()` design
// buffered everything the slower side had not consumed yet: up to the whole compressed body.)
//
// A failure on either side stops the other; on failure the object is deleted best-effort and a typed ApiError is
// thrown.
import { ApiError } from "@vt/contracts";
import { createTraceGzipValidator, type TraceGzipValidator, type TraceValidatorOptions } from "./validate";

export interface StreamValidatedUploadInput extends TraceValidatorOptions {
  bucket: R2Bucket;
  body: ReadableStream<Uint8Array> | null;
  /** Exact byte length of the (compressed) body, from `Content-Length`. */
  contentLength: number;
  r2Key: string;
  /** Lowercase hex SHA-256 the client declared; R2 verifies it while storing. */
  sha256Hex: string;
  /** Replaces the default gzip trace validator. Meant for tests (for example a deliberately slow validator). */
  validator?: TraceGzipValidator;
}

export interface StreamValidatedUploadResult {
  /** Measured size of the decompressed trace in bytes. */
  rawBytes: number;
}

/** The original upload error, with a marker that Cron must retry deleting its R2 key. */
export class UploadCleanupFailed extends ApiError {
  constructor(failure: ApiError) {
    super(failure.code, failure.message, failure.details);
  }
}

/** Translate an R2 `put` failure into the API error contract. Exported for tests. */
export function mapR2PutError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/sha-?256|checksum|digest|\(10037\)/i.test(msg)) {
    return new ApiError("CHECKSUM_MISMATCH", "X-Trace-Sha256 does not match the uploaded bytes");
  }
  if (/fixed|length|too many bytes|too few bytes|content-length/i.test(msg)) {
    return new ApiError("VALIDATION_ERROR", "Body length does not match Content-Length");
  }
  return new ApiError("INTERNAL_ERROR", "Failed to store trace");
}

export async function streamValidatedUploadToR2(
  input: StreamValidatedUploadInput,
): Promise<StreamValidatedUploadResult> {
  const { bucket, body, contentLength, r2Key } = input;
  if (!body) throw new ApiError("VALIDATION_ERROR", "Request body is required");

  // Two scopes, so that the validator is always told about a failure elsewhere before its input is cut off (it
  // would otherwise report the cut as broken gzip), and so that a put which fails once the whole body has been
  // delivered (a checksum mismatch) leaves the validator to finish: its verdict on that body is what the client
  // must fix first.
  const pumpAbort = new AbortController();
  const validationAbort = new AbortController();
  const r2Release = new AbortController();
  const fixed = new FixedLengthStream(contentLength);
  const gate = new TransformStream<Uint8Array, Uint8Array>();
  let bytesRead = 0;

  const validation = (input.validator ?? createTraceGzipValidator(input))
    .validate(gate.readable, validationAbort.signal)
    .catch((err: unknown) => {
      pumpAbort.abort(err);
      throw err;
    });
  const pumping = pumpToBoth(body, fixed.writable, gate.writable, {
    signal: pumpAbort.signal,
    releaseA: r2Release.signal,
    // Once the declared length has been read, what R2 makes of it arrives through `putting`; a write to R2 that
    // fails from then on must not stop the validator from seeing the rest.
    aIsOptional: () => bytesRead >= contentLength,
    onRead: (bytes) => {
      bytesRead += bytes;
      // Checked here, not left to the FixedLengthStream: its refusal of the extra bytes is a write failure on
      // the R2 side, which is tolerated once the declared length has been read.
      if (bytesRead > contentLength) {
        throw new ApiError("VALIDATION_ERROR", "Body length does not match Content-Length");
      }
    },
    onFailure: (err) => validationAbort.abort(err),
  });
  // In an async function so that a `put` that throws synchronously is a rejection like any other.
  const putting = (async () =>
    bucket.put(r2Key, fixed.readable, {
      sha256: input.sha256Hex,
      httpMetadata: { contentType: "application/gzip" },
    }))().catch((err: unknown) => {
    if (bytesRead < contentLength) {
      validationAbort.abort(err);
      pumpAbort.abort(err);
    } else {
      // `put` may have failed without taking everything written to it; do not leave that write pending, and do
      // not wait for more of a body whose declared length has already arrived.
      r2Release.abort(err);
    }
    throw err;
  });

  const [v, p, u] = await Promise.allSettled([validation, pumping, putting]);

  if (v.status === "fulfilled" && u.status === "fulfilled") {
    // R2 stored exactly `contentLength` bytes with the declared hash and the whole body validated, so there is
    // nothing left for a pump error to invalidate.
    return { rawBytes: v.value.rawBytes };
  }
  // Prefer the validation verdict: it is what the client must fix, and it triggered the abort of the R2 side.
  let failure: ApiError;
  if (v.status === "rejected" && v.reason instanceof ApiError) failure = v.reason;
  else if (u.status === "rejected") failure = mapR2PutError(u.reason);
  else if (v.status === "rejected") failure = mapR2PutError(v.reason);
  else if (p.status === "rejected") failure = mapR2PutError(p.reason);
  else failure = new ApiError("INTERNAL_ERROR", "Upload failed");
  try {
    await bucket.delete(r2Key);
  } catch {
    throw new UploadCleanupFailed(failure);
  }
  throw failure;
}

interface PumpOptions {
  /** Aborting cancels `src` and aborts both writables. */
  signal: AbortSignal;
  /** Aborting aborts `a` and ends the copy as if `src` had ended: `b` is closed normally. */
  releaseA: AbortSignal;
  /** While this returns true, a failed write to `a` (or close of it) does not fail the copy. */
  aIsOptional(): boolean;
  /** Called with the size of each chunk as it is read, before it is written; may throw to fail the copy. */
  onRead(bytes: number): void;
  /** Called with a failure of the copy itself, before the writables are aborted. */
  onFailure(err: unknown): void;
}

/**
 * Copy `src` into both `a` and `b`, one chunk at a time, waiting for both writes before the next read.
 *
 * A reader/writer loop on purpose: workerd does not implement `pipeTo` into a FixedLength/Identity TransformStream
 * writable from every kind of readable ("Inter-TransformStream ReadableStream.pipeTo() is not implemented").
 */
async function pumpToBoth(
  src: ReadableStream<Uint8Array>,
  a: WritableStream<Uint8Array>,
  b: WritableStream<Uint8Array>,
  opts: PumpOptions,
): Promise<void> {
  const { signal } = opts;
  const writerA = a.getWriter();
  const writerB = b.getWriter();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const stop = (reason: unknown) => {
    reader?.cancel(reason).catch(() => {});
    writerA.abort(reason).catch(() => {});
    writerB.abort(reason).catch(() => {});
  };
  const onAbort = () => stop(signal.reason);
  const onReleaseA = () => {
    writerA.abort(opts.releaseA.reason).catch(() => {});
    reader?.cancel(opts.releaseA.reason).catch(() => {});
  };
  const toA = (step: Promise<void>) =>
    step.catch((err: unknown) => {
      if (!opts.aIsOptional()) throw err;
    });
  signal.addEventListener("abort", onAbort, { once: true });
  opts.releaseA.addEventListener("abort", onReleaseA, { once: true });
  try {
    // Inside the `try`: a body that is already locked must still abort both writables, or R2 waits forever.
    reader = src.getReader();
    for (;;) {
      if (signal.aborted) throw signal.reason;
      const { done, value } = await reader.read().catch((): ReadableStreamReadResult<Uint8Array> => {
        if (signal.aborted) throw signal.reason;
        // Cancelling a read (see `onReleaseA`) ends it with `done` or with a rejection, depending on the stream.
        if (opts.releaseA.aborted) return { done: true, value: undefined };
        // The request body itself failed (for example the client went away). Reported like a body that ends
        // in the middle of its gzip data, which is what the validator used to make of it.
        throw new ApiError("INVALID_GZIP", "Body is not valid gzip data");
      });
      // A reader cancelled by `signal` reports `done`; that is an abort, not the end of the body.
      if (signal.aborted) throw signal.reason;
      if (done || opts.releaseA.aborted) break;
      opts.onRead(value.byteLength);
      await Promise.all([toA(writerA.write(value)), writerB.write(value)]);
    }
    await Promise.all([toA(writerA.close()), writerB.close()]);
  } catch (err) {
    if (!signal.aborted) opts.onFailure(err);
    stop(err);
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort);
    opts.releaseA.removeEventListener("abort", onReleaseA);
  }
}

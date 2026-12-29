// Streaming validated upload to R2 (PLAN §13.2A step 3).
//
// body ─▶ one loop ─▶ FixedLengthStream(contentLength) ─▶ bucket.put(key, { sha256 })
//             │
//             └─▶ inspector: gzip magic, "traceEvents" prefix of the first few KiB, declared raw size (validate.ts)
//
// The loop reads one chunk, shows it to the inspector (which keeps at most the first few KiB) and waits for R2 to
// take it before reading the next one. The FixedLengthStream does not buffer, so the request body is read at R2's
// pace and memory stays at about one chunk whatever the body size and however slow R2 or the client is. The body is
// not decompressed here; see validate.ts for what is and is not checked.
//
// On failure the object is deleted best-effort and a typed ApiError is thrown.
import { ApiError } from "@vt/contracts";
import {
  createTraceInspector,
  type TraceInspector,
  type TraceValidationResult,
  type TraceValidatorOptions,
} from "./validate";

export interface StreamValidatedUploadInput extends TraceValidatorOptions {
  bucket: R2Bucket;
  body: ReadableStream<Uint8Array> | null;
  /** Exact byte length of the (compressed) body, from `Content-Length`. */
  contentLength: number;
  r2Key: string;
  /** Lowercase hex SHA-256 the client declared; R2 verifies it while storing. */
  sha256Hex: string;
}

/** `rawBytes` is the uncompressed size the gzip trailer declares: client-supplied, for display only. */
export type StreamValidatedUploadResult = TraceValidationResult;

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

  const abort = new AbortController();
  const stored = new AbortController();
  const fixed = new FixedLengthStream(contentLength);
  const inspector = createTraceInspector(input);
  // A trace that is refused on its opening bytes stops the upload there instead of storing the rest first.
  inspector.early.catch((err: unknown) => abort.abort(err));

  const pumping = pump(body, fixed.writable, inspector, contentLength, abort.signal, stored.signal);
  // In an async function so that a `put` that throws synchronously is a rejection like any other.
  const putting = (async () =>
    bucket.put(r2Key, fixed.readable, {
      sha256: input.sha256Hex,
      httpMetadata: { contentType: "application/gzip" },
    }))().then(
    (object) => {
      // `put` is done with the stream, whether or not it took everything written to it; see `pump`.
      stored.abort();
      return object;
    },
    (err: unknown) => {
      // `put` may have failed without taking what was written to it; do not leave that write (or a read) pending.
      abort.abort(err);
      throw err;
    },
  );

  const [p, u] = await Promise.allSettled([pumping, putting]);
  if (p.status === "fulfilled" && u.status === "fulfilled") return p.value;

  // Prefer what the inspector or the length check found: it is what the client must fix.
  let failure: ApiError;
  if (p.status === "rejected" && p.reason instanceof ApiError) failure = p.reason;
  else if (u.status === "rejected") failure = mapR2PutError(u.reason);
  else if (p.status === "rejected") failure = mapR2PutError(p.reason);
  else failure = new ApiError("INTERNAL_ERROR", "Upload failed");
  try {
    await bucket.delete(r2Key);
  } catch {
    throw new UploadCleanupFailed(failure);
  }
  throw failure;
}

const lengthMismatch = () => new ApiError("VALIDATION_ERROR", "Body length does not match Content-Length");

/**
 * Copy `src` into `sink` one chunk at a time, waiting for each write before the next read, and return the
 * inspector's result. Aborting `signal` cancels `src` and aborts `sink`. Aborting `stored` says that nothing reads
 * `sink` any more: writes to it stop mattering, and the rest of `src` goes to the inspector only.
 *
 * A reader/writer loop on purpose: workerd does not implement `pipeTo` into a FixedLengthStream writable from
 * every kind of readable ("Inter-TransformStream ReadableStream.pipeTo() is not implemented").
 */
async function pump(
  src: ReadableStream<Uint8Array>,
  sink: WritableStream<Uint8Array>,
  inspector: TraceInspector,
  contentLength: number,
  signal: AbortSignal,
  stored: AbortSignal,
): Promise<TraceValidationResult> {
  const writer = sink.getWriter();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bytesRead = 0;
  const stop = (reason: unknown) => {
    reader?.cancel(reason).catch(() => {});
    writer.abort(reason).catch(() => {});
  };
  const onAbort = () => stop(signal.reason);
  const onStored = () => void writer.abort().catch(() => {});
  const toSink = (step: Promise<void>) =>
    step.catch((err: unknown) => {
      if (!stored.aborted) throw err;
    });
  signal.addEventListener("abort", onAbort, { once: true });
  stored.addEventListener("abort", onStored, { once: true });
  try {
    // Inside the `try`: a body that is already locked must still abort the writable, or R2 waits forever.
    reader = src.getReader();
    for (;;) {
      if (signal.aborted) throw signal.reason;
      const { done, value } = await reader.read().catch((): never => {
        if (signal.aborted) throw signal.reason;
        // The request body itself failed (for example the client went away): the gzip data is incomplete.
        throw new ApiError("INVALID_GZIP", "Body is not valid gzip data");
      });
      // A reader cancelled by `signal` reports `done`; that is an abort, not the end of the body.
      if (signal.aborted) throw signal.reason;
      if (done) break;
      bytesRead += value.byteLength;
      // Checked here so that it is reported as such, whatever R2 has made of the declared length by now.
      if (bytesRead > contentLength) throw lengthMismatch();
      inspector.push(value);
      await toSink(writer.write(value));
    }
    // Also checked here: once `stored` has fired, the sink no longer reports a body that ended early.
    if (bytesRead !== contentLength) throw lengthMismatch();
    await toSink(writer.close());
  } catch (err) {
    stop(err);
    // R2 refusing a body that arrived in full (a checksum mismatch, say) does not make the inspector's verdict on
    // that body moot: a trace that is itself invalid is reported as that, which is what the client must fix first.
    if (bytesRead === contentLength && !(err instanceof ApiError)) {
      await inspector.end();
    }
    inspector.cancel(err);
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort);
    stored.removeEventListener("abort", onStored);
  }
  return inspector.end();
}

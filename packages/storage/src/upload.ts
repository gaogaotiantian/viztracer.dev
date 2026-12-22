// Streaming validated upload to R2 (PLAN §13.2A step 3).
//
// body ──tee──▶ A: gzip magic → DecompressionStream → byte cap → "traceEvents" prefix check
//           └─▶ B: FixedLengthStream(contentLength) ──▶ bucket.put(key, { sha256 })
// Any failure in A aborts B (AbortController), any failure in B cancels A; on failure the object is deleted
// best-effort and a typed ApiError is thrown.
//
// tee() buffers the chunks the slower branch has not consumed yet. A (CPU-bound decompression) is normally the slower
// branch, so memory is bounded by the compressed body (≤ 25 MiB, accepted by PLAN §13.2A for v1.0) — never by the
// decompressed size: A discards its output and a bomb is cut off at the cap/prefix check.
import { ApiError } from "@vt/contracts";
import { createTraceGzipValidator, type TraceValidatorOptions } from "./validate";

export interface StreamValidatedUploadInput extends TraceValidatorOptions {
  bucket: R2Bucket;
  body: ReadableStream<Uint8Array> | null;
  /** Exact byte length of the (compressed) body, from `Content-Length`. */
  contentLength: number;
  r2Key: string;
  /** Lowercase hex SHA-256 the client declared; R2 verifies it while storing. */
  sha256Hex: string;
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

export async function streamValidatedUploadToR2(input: StreamValidatedUploadInput): Promise<void> {
  const { bucket, body, contentLength, r2Key } = input;
  if (!body) throw new ApiError("VALIDATION_ERROR", "Request body is required");

  const ac = new AbortController();
  const [branchA, branchB] = body.tee();
  const fixed = new FixedLengthStream(contentLength);

  const validation = createTraceGzipValidator(input)
    .validate(branchA, ac.signal)
    .catch((err: unknown) => {
      ac.abort(err);
      throw err;
    });
  const piping = pump(branchB, fixed.writable, ac.signal);
  const putting = bucket
    .put(r2Key, fixed.readable, {
      sha256: input.sha256Hex,
      httpMetadata: { contentType: "application/gzip" },
    })
    .catch((err: unknown) => {
      ac.abort(err);
      throw err;
    });

  const [v, p, u] = await Promise.allSettled([validation, piping, putting]);

  if (v.status === "fulfilled" && u.status === "fulfilled") {
    // p can only have failed after put succeeded if the stream was already closed; ignore.
    return;
  }
  // Prefer the validation verdict: it is what the client must fix, and it triggered the abort of B/put.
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

/**
 * Copy `src` into `dst` honoring `signal`. Used instead of `pipeTo` because workerd does not implement
 * `pipeTo` from a `tee()` branch into a (Identity/FixedLength)TransformStream writable
 * ("Inter-TransformStream ReadableStream.pipeTo() is not implemented").
 */
async function pump(
  src: ReadableStream<Uint8Array>,
  dst: WritableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<void> {
  const reader = src.getReader();
  const writer = dst.getWriter();
  const onAbort = () => {
    reader.cancel(signal.reason).catch(() => {});
    writer.abort(signal.reason).catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) throw signal.reason;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writer.write(value);
    }
    await writer.close();
  } catch (err) {
    onAbort();
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

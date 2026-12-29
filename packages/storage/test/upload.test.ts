import { env } from "cloudflare:workers";
import { ApiError, sha256Hex } from "@vt/contracts";
import {
  bytesToStream,
  corruptGzip,
  countingStream,
  GZIP_BOMB_EXPANDED_BYTES,
  gunzipText,
  gzip,
  gzipBombBytes,
  nonTraceGzip,
  notGzipBytes,
  smallTraceV2,
  utf8,
} from "@vt/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import {
  copyObject,
  createTraceGzipValidator,
  deleteKeys,
  streamValidatedUploadToR2,
  type TraceGzipValidator,
  UploadCleanupFailed,
  validateGzipTraceStream,
} from "../src";

const bucket = env.TRACE_BUCKET;

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof ApiError ? e.code : `non-ApiError: ${String(e)}`;
  }
  return "resolved";
}

describe("validateGzipTraceStream", () => {
  it("accepts a trace and tolerates leading whitespace/BOM", async () => {
    await validateGzipTraceStream(bytesToStream(await gzip(smallTraceV2())));
    await validateGzipTraceStream(bytesToStream(await gzip(`﻿ \n${smallTraceV2()}`)));
  });

  it("accepts a BOM that arrives split across decompressed chunks", async () => {
    // A stored (uncompressed) deflate block maps input bytes to output bytes one to one, and the gzip FEXTRA field
    // pads the header, so the validator's first 4096-byte slice ends after exactly `bomBytes` bytes of the BOM.
    const crcTable = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    });
    const storedGzip = (data: Uint8Array, extraLength: number) => {
      let crc = 0xffffffff;
      for (const byte of data) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
      crc = (crc ^ 0xffffffff) >>> 0;
      const out = new Uint8Array(12 + extraLength + 5 + data.byteLength + 8);
      const view = new DataView(out.buffer);
      out.set([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 0, 255]);
      view.setUint16(10, extraLength, true);
      let at = 12 + extraLength;
      out[at] = 1; // final block, stored
      view.setUint16(at + 1, data.byteLength, true);
      view.setUint16(at + 3, ~data.byteLength & 0xffff, true);
      at += 5;
      out.set(data, at);
      view.setUint32(at + data.byteLength, crc, true);
      view.setUint32(at + data.byteLength + 4, data.byteLength, true);
      return out;
    };
    const trace = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(smallTraceV2())]);
    for (const bomBytes of [1, 2]) {
      const gz = storedGzip(trace, 4096 - 12 - 5 - bomBytes);
      expect(await validateGzipTraceStream(bytesToStream(gz))).toEqual({ rawBytes: trace.byteLength });
    }
  });

  it("maps failures to typed errors", async () => {
    expect(await codeOf(validateGzipTraceStream(bytesToStream(notGzipBytes())))).toBe("INVALID_GZIP");
    expect(await codeOf(validateGzipTraceStream(bytesToStream(await corruptGzip())))).toBe("INVALID_GZIP");
    expect(await codeOf(validateGzipTraceStream(bytesToStream(await nonTraceGzip())))).toBe(
      "INVALID_TRACE_JSON",
    );
    expect(await codeOf(validateGzipTraceStream(bytesToStream(await gzip(""))))).toBe("INVALID_TRACE_JSON");
    expect(
      await codeOf(validateGzipTraceStream(bytesToStream(await gzip(`[${" ".repeat(10)}"traceEvents"]`)))),
    ).toBe("INVALID_TRACE_JSON");
  });

  it("cuts a gzip bomb off at the cap without reading the whole input", async () => {
    const bomb = await gzipBombBytes();
    const { stream, total } = countingStream();
    const code = await codeOf(validateGzipTraceStream(bytesToStream(bomb, 4096).pipeThrough(stream)));
    expect(code).toBe("DECOMPRESSION_LIMIT_EXCEEDED");
    expect(GZIP_BOMB_EXPANDED_BYTES).toBeGreaterThan(512 * 1024 * 1024);
    expect(total()).toBeLessThanOrEqual(bomb.byteLength);
  }, 60_000);

  // DecompressionStream in workerd accepts input without waiting for its output to be read, so a validator that
  // writes freely lets the decompressed bytes pile up in memory. Reading the body only as fast as the output is
  // consumed shows up here as: the cap is hit after a few KiB of the bomb, not after most of it.
  it("reads the body no faster than the decompressed output is consumed", async () => {
    const bomb = await gzipBombBytes();
    expect(bomb.byteLength).toBeGreaterThan(512 * 1024);
    const { stream, total } = countingStream();
    const code = await codeOf(
      validateGzipTraceStream(bytesToStream(bomb, 4096).pipeThrough(stream), {
        maxDecompressedBytes: 8 * 1024 * 1024,
      }),
    );
    expect(code).toBe("DECOMPRESSION_LIMIT_EXCEEDED");
    expect(total()).toBeLessThanOrEqual(64 * 1024);

    // The same when the whole bomb arrives as one chunk: count what is written to the decompressor directly.
    // 64 MiB of output is about 16 slices of 4096 bytes at this bomb's ratio; unpaced, all ~175 are written.
    const write = vi.spyOn(WritableStreamDefaultWriter.prototype, "write");
    try {
      const oneChunk = validateGzipTraceStream(bytesToStream(bomb, bomb.byteLength), {
        maxDecompressedBytes: 64 * 1024 * 1024,
      });
      expect(await codeOf(oneChunk)).toBe("DECOMPRESSION_LIMIT_EXCEEDED");
      expect(write.mock.calls.length).toBeGreaterThan(8);
      expect(write.mock.calls.length).toBeLessThanOrEqual(32);
    } finally {
      write.mockRestore();
    }
  }, 60_000);
});

describe("streamValidatedUploadToR2", () => {
  async function upload(
    bytes: Uint8Array<ArrayBuffer>,
    key: string,
    overrides: { sha?: string; length?: number } = {},
  ) {
    return streamValidatedUploadToR2({
      bucket,
      body: bytesToStream(bytes),
      contentLength: overrides.length ?? bytes.byteLength,
      r2Key: key,
      sha256Hex: overrides.sha ?? (await sha256Hex(bytes)),
    });
  }

  it("stores the exact bytes with gzip content type", async () => {
    const bytes = await gzip(smallTraceV2());
    const result = await upload(bytes, "traces/ok.json.gz");
    expect(result).toEqual({ rawBytes: utf8(smallTraceV2()).byteLength });
    const obj = await bucket.get("traces/ok.json.gz");
    expect(obj?.httpMetadata?.contentType).toBe("application/gzip");
    expect(
      await gunzipText(new Uint8Array(await (obj?.arrayBuffer() ?? Promise.resolve(new ArrayBuffer(0))))),
    ).toBe(smallTraceV2());
  });

  it("sha256 mismatch -> CHECKSUM_MISMATCH and no object", async () => {
    const bytes = await gzip(smallTraceV2());
    expect(await codeOf(upload(bytes, "traces/badsha.json.gz", { sha: "0".repeat(64) }))).toBe(
      "CHECKSUM_MISMATCH",
    );
    expect(await bucket.head("traces/badsha.json.gz")).toBeNull();
  });

  it("wrong Content-Length -> VALIDATION_ERROR and no object", async () => {
    const bytes = await gzip(smallTraceV2());
    expect(await codeOf(upload(bytes, "traces/short.json.gz", { length: bytes.byteLength - 5 }))).toBe(
      "VALIDATION_ERROR",
    );
    expect(await codeOf(upload(bytes, "traces/long.json.gz", { length: bytes.byteLength + 5 }))).toBe(
      "VALIDATION_ERROR",
    );
    // Extra bytes arriving as a chunk of their own, after the declared length has been stored in full.
    const declared = bytes.byteLength - 5;
    const extraChunk = streamValidatedUploadToR2({
      bucket,
      body: bytesToStream(bytes, declared),
      contentLength: declared,
      r2Key: "traces/short2.json.gz",
      sha256Hex: await sha256Hex(bytes.subarray(0, declared)),
    });
    expect(await codeOf(extraChunk)).toBe("VALIDATION_ERROR");
    expect(await bucket.head("traces/short2.json.gz")).toBeNull();
    expect(await bucket.head("traces/short.json.gz")).toBeNull();
    expect(await bucket.head("traces/long.json.gz")).toBeNull();
  });

  it("invalid trace / bomb -> typed error and no object", async () => {
    expect(await codeOf(upload(await nonTraceGzip(), "traces/nt.json.gz"))).toBe("INVALID_TRACE_JSON");
    expect(await codeOf(upload(await corruptGzip(), "traces/cg.json.gz"))).toBe("INVALID_GZIP");
    expect(await codeOf(upload(await gzipBombBytes(), "traces/bomb.json.gz"))).toBe(
      "DECOMPRESSION_LIMIT_EXCEEDED",
    );
    for (const k of ["nt", "cg", "bomb"]) expect(await bucket.head(`traces/${k}.json.gz`)).toBeNull();
  }, 60_000);

  it("reports what is wrong with the trace even when the checksum is wrong too", async () => {
    const wrong = { sha: "0".repeat(64) };
    expect(await codeOf(upload(await nonTraceGzip(), "traces/both1.json.gz", wrong))).toBe(
      "INVALID_TRACE_JSON",
    );
    expect(await codeOf(upload(new Uint8Array([0x1f]), "traces/both2.json.gz", wrong))).toBe("INVALID_GZIP");
  });

  it("a put that rejects without reading the body ends the upload", async () => {
    const deleted: string[] = [];
    const refusing = {
      put: () => Promise.reject(new Error("R2 failed")),
      delete: async (key: string) => void deleted.push(key),
    } as unknown as R2Bucket;
    const attempt = async (bytes: Uint8Array<ArrayBuffer>, chunkSize: number) =>
      codeOf(
        streamValidatedUploadToR2({
          bucket: refusing,
          body: bytesToStream(bytes, chunkSize),
          contentLength: bytes.byteLength,
          r2Key: "traces/refused.json.gz",
          sha256Hex: await sha256Hex(bytes),
        }),
      );
    const valid = await gzip(smallTraceV2());
    // Whole body in one chunk (already "delivered" when put rejects) and in many.
    expect(await attempt(valid, valid.byteLength)).toBe("INTERNAL_ERROR");
    expect(await attempt(valid, 16)).toBe("INTERNAL_ERROR");
    expect(await attempt(await nonTraceGzip(), 1 << 20)).toBe("INVALID_TRACE_JSON");
    expect(deleted.length).toBe(3);

    // The declared length has arrived but the body is a native stream that is still open when put fails.
    const open = new IdentityTransformStream();
    const writer = open.writable.getWriter();
    writer.write(valid).catch(() => {});
    const stillOpen = streamValidatedUploadToR2({
      bucket: refusing,
      body: open.readable,
      contentLength: valid.byteLength,
      r2Key: "traces/refused-open.json.gz",
      sha256Hex: await sha256Hex(valid),
    });
    expect(await codeOf(stillOpen)).toBe("INTERNAL_ERROR");
  });

  it("a request body that fails or is already locked ends the upload instead of hanging", async () => {
    const gz = await gzip(smallTraceV2());
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(gz.subarray(0, 20));
      },
      pull(controller) {
        controller.error(new Error("client went away"));
      },
    });
    const locked = bytesToStream(gz);
    locked.getReader();
    for (const [body, key] of [
      [failing, "traces/body-fails.json.gz"],
      [locked, "traces/body-locked.json.gz"],
    ] as const) {
      const code = await codeOf(
        streamValidatedUploadToR2({
          bucket,
          body,
          contentLength: gz.byteLength,
          r2Key: key,
          sha256Hex: await sha256Hex(gz),
        }),
      );
      expect(code).toBe(body === failing ? "INVALID_GZIP" : "INTERNAL_ERROR");
      expect(await bucket.head(key)).toBeNull();
    }
  });
});

// The body is read in one pass that waits for both the R2 side and the validation side before the next read, so
// whichever side is slow, only a few chunks may ever be in flight. "Lead" below is how many body bytes have been
// read ahead of what the slow side has finished with; with the earlier tee() it grew to the whole body.
describe("streamValidatedUploadToR2 backpressure", () => {
  const CHUNK = 16 * 1024;
  const MAX_LEAD = 4 * CHUNK;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

  /** A valid trace that barely compresses: `rawBytes` of JSON whose payload is pseudo-random base64 characters. */
  function noisyTrace(rawBytes: number): Uint8Array<ArrayBuffer> {
    const alphabet = utf8("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
    const head = utf8('{"traceEvents":[],"blob":"');
    const tail = utf8('"}');
    const out = new Uint8Array(rawBytes);
    out.set(head, 0);
    let x = 0x9e3779b9;
    for (let i = head.byteLength; i < rawBytes - tail.byteLength; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      out[i] = alphabet[(x >>> 8) & 63] ?? 65;
    }
    out.set(tail, rawBytes - tail.byteLength);
    return out;
  }

  /** `bytes` as a body in `CHUNK` pieces that reports how many bytes have been read from it so far. */
  function meteredBody(bytes: Uint8Array) {
    let read = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (read >= bytes.byteLength) return controller.close();
          controller.enqueue(bytes.subarray(read, read + CHUNK));
          read = Math.min(read + CHUNK, bytes.byteLength);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { stream, read: () => read, cancelled: () => cancelled };
  }

  /** An R2 stand-in whose `put` takes a pause per chunk, or fails after `failAfterBytes`. */
  function fakeBucket(opts: { onChunk?: (consumed: number) => void; failAfterBytes?: number } = {}) {
    const deleted: string[] = [];
    const fake = {
      async put(_key: string, value: ReadableStream<Uint8Array>) {
        let consumed = 0;
        const reader = value.getReader();
        for (;;) {
          const { done, value: chunk } = await reader.read();
          if (done) return null;
          await tick();
          consumed += chunk.byteLength;
          opts.onChunk?.(consumed);
          if (opts.failAfterBytes !== undefined && consumed >= opts.failAfterBytes) {
            const err = new Error("simulated R2 outage");
            await reader.cancel(err);
            throw err;
          }
        }
      },
      async delete(key: string) {
        deleted.push(key);
      },
    };
    return { bucket: fake as unknown as R2Bucket, deleted };
  }

  it("a slow R2 side holds back reading the body", async () => {
    const raw = noisyTrace(2 * 1024 * 1024);
    const gz = await gzip(raw);
    expect(gz.byteLength).toBeGreaterThan(60 * CHUNK);
    const body = meteredBody(gz);
    let maxLead = 0;
    const { bucket: slow } = fakeBucket({
      onChunk: (consumed) => {
        maxLead = Math.max(maxLead, body.read() - consumed);
      },
    });
    const result = await streamValidatedUploadToR2({
      bucket: slow,
      body: body.stream,
      contentLength: gz.byteLength,
      r2Key: "traces/slow-r2.json.gz",
      sha256Hex: await sha256Hex(gz),
    });
    expect(result.rawBytes).toBe(raw.byteLength);
    expect(body.read()).toBe(gz.byteLength);
    expect(maxLead).toBeLessThanOrEqual(MAX_LEAD);
  }, 60_000);

  it("a slow validation side holds back reading the body, and the object is still stored intact", async () => {
    const raw = noisyTrace(2 * 1024 * 1024);
    const gz = await gzip(raw);
    const body = meteredBody(gz);
    let maxLead = 0;
    let validated = 0;
    const real = createTraceGzipValidator();
    const slowValidator: TraceGzipValidator = {
      validate(stream, signal) {
        const slow = new TransformStream<Uint8Array, Uint8Array>({
          async transform(chunk, controller) {
            await tick();
            validated += chunk.byteLength;
            maxLead = Math.max(maxLead, body.read() - validated);
            controller.enqueue(chunk);
          },
        });
        return real.validate(stream.pipeThrough(slow), signal);
      },
    };
    const result = await streamValidatedUploadToR2({
      bucket,
      body: body.stream,
      contentLength: gz.byteLength,
      r2Key: "traces/slow-validation.json.gz",
      sha256Hex: await sha256Hex(gz),
      validator: slowValidator,
    });
    expect(result.rawBytes).toBe(raw.byteLength);
    expect(validated).toBe(gz.byteLength);
    expect(maxLead).toBeLessThanOrEqual(MAX_LEAD);
    const stored = await bucket.get("traces/slow-validation.json.gz");
    expect(await sha256Hex(new Uint8Array(await (stored?.arrayBuffer() ?? new ArrayBuffer(0))))).toBe(
      await sha256Hex(gz),
    );
  }, 60_000);

  it("an R2 failure in the middle of the body stops the upload and cleans up", async () => {
    const gz = await gzip(noisyTrace(2 * 1024 * 1024));
    const body = meteredBody(gz);
    const { bucket: failing, deleted } = fakeBucket({ failAfterBytes: 10 * CHUNK });
    const code = await codeOf(
      streamValidatedUploadToR2({
        bucket: failing,
        body: body.stream,
        contentLength: gz.byteLength,
        r2Key: "traces/r2-outage.json.gz",
        sha256Hex: await sha256Hex(gz),
      }),
    );
    expect(code).toBe("INTERNAL_ERROR");
    expect(body.cancelled()).toBe(true);
    expect(body.read()).toBeLessThanOrEqual(10 * CHUNK + MAX_LEAD);
    expect(deleted).toEqual(["traces/r2-outage.json.gz"]);

    // When the object cannot be deleted either, the same error comes back marked for Cron to retry the delete.
    const stuck = fakeBucket({ failAfterBytes: 10 * CHUNK });
    stuck.bucket.delete = () => Promise.reject(new Error("still down"));
    const err = await streamValidatedUploadToR2({
      bucket: stuck.bucket,
      body: meteredBody(gz).stream,
      contentLength: gz.byteLength,
      r2Key: "traces/r2-outage-2.json.gz",
      sha256Hex: await sha256Hex(gz),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadCleanupFailed);
    expect(err).toMatchObject({ code: "INTERNAL_ERROR" });
  }, 60_000);

  it("stores a body larger than 25 MiB and reports its raw size", async () => {
    const raw = noisyTrace(36 * 1024 * 1024);
    const gz = await gzip(raw);
    expect(gz.byteLength).toBeGreaterThan(25 * 1024 * 1024);
    const result = await streamValidatedUploadToR2({
      bucket,
      body: bytesToStream(gz),
      contentLength: gz.byteLength,
      r2Key: "traces/large.json.gz",
      sha256Hex: await sha256Hex(gz),
    });
    expect(result.rawBytes).toBe(raw.byteLength);
    expect((await bucket.head("traces/large.json.gz"))?.size).toBe(gz.byteLength);
  }, 120_000);
});

describe("r2 helpers", () => {
  it("deleteKeys and copyObject", async () => {
    await bucket.put("anon/a.json.gz", "hello", { httpMetadata: { contentType: "application/gzip" } });
    expect(await copyObject(bucket, "anon/a.json.gz", "quarantine/a.json.gz")).toBe(true);
    expect(await copyObject(bucket, "anon/missing", "quarantine/x")).toBe(false);
    const copy = await bucket.get("quarantine/a.json.gz");
    expect(await copy?.text()).toBe("hello");
    expect(copy?.httpMetadata?.contentType).toBe("application/gzip");
    expect(await deleteKeys(bucket, ["anon/a.json.gz", "quarantine/a.json.gz", "nope"])).toBe(true);
    expect(await bucket.head("anon/a.json.gz")).toBeNull();
    expect(await deleteKeys(bucket, [])).toBe(true);
  });
});

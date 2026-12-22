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
} from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { copyObject, deleteKeys, streamValidatedUploadToR2, validateGzipTraceStream } from "../src";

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
    await upload(bytes, "traces/ok.json.gz");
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

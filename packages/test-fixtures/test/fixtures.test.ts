import { describe, expect, it } from "vitest";
import {
  BIG_BASE_TIME_NS,
  combinedLegacyTrace,
  corruptGzip,
  countBytes,
  countingStream,
  dumpRawTrace,
  GZIP_BOMB_EXPANDED_BYTES,
  generatorToStream,
  gunzip,
  gzipBombBytes,
  gzipStream,
  largeTraceStream,
  legacyTraceV1,
  MiB,
  nonTraceGzip,
  notGzipBytes,
  numericEdgeTrace,
  readAll,
  SENSITIVE_PATH_PREFIX,
  SMALL_TRACE_EXPECTED,
  smallTraceV2,
} from "../src/index";

/** lenient parser: quote the non-standard tokens, keep big ints approximate */
const lenient = (s: string): Record<string, unknown> =>
  JSON.parse(
    s
      .replace(/-Infinity/g, '"-Infinity"')
      .replace(/\bInfinity\b/g, '"Infinity"')
      .replace(/\bNaN\b/g, '"NaN"'),
  );

describe("small traces", () => {
  it("v2 has the expected shape and counts", () => {
    const t = lenient(smallTraceV2()) as {
      traceEvents: { ph: string; name: string; args?: { func_args?: unknown; return_value?: unknown } }[];
      metadata: {
        viztracer_version: string;
        viztracer_file_info: { files: Record<string, [string, number]> };
      };
    };
    expect(Object.keys(t)).toEqual(["traceEvents", "metadata"]); // metadata AFTER traceEvents
    expect(t.traceEvents).toHaveLength(SMALL_TRACE_EXPECTED.eventCount);
    expect(t.metadata.viztracer_version).toBe("2.0.0");
    expect(Object.keys(t.metadata.viztracer_file_info.files)).toHaveLength(
      SMALL_TRACE_EXPECTED.sourceFileCount,
    );
    const c = SMALL_TRACE_EXPECTED.sensitiveCounts;
    expect(t.traceEvents.filter((e) => e.args?.func_args).length).toBe(c.funcArgs);
    expect(t.traceEvents.filter((e) => e.args?.return_value).length).toBe(c.returnValue);
    expect(t.traceEvents.filter((e) => e.name.startsWith("print - ")).length).toBe(c.print);
    expect(t.traceEvents.filter((e) => e.name.startsWith("logging - ")).length).toBe(c.logging);
    expect(smallTraceV2()).toContain(SENSITIVE_PATH_PREFIX);
  });

  it("legacy / combined / dump_raw differ in the way the version gate cares about", () => {
    const legacy = lenient(legacyTraceV1());
    expect(legacy).toHaveProperty("file_info");
    expect(legacy).toHaveProperty("viztracer_metadata");
    expect(legacy).not.toHaveProperty("metadata");
    const combined = lenient(combinedLegacyTrace());
    expect(combined).toHaveProperty("file_info");
    expect((combined.metadata as { viztracer_version: string }).viztracer_version).toBe("2.0.0");
    expect((lenient(dumpRawTrace()).metadata as Record<string, unknown>).viztracer_version).toBeUndefined();
  });

  it("numeric edge trace keeps raw NaN/Infinity/-Infinity and a > 2^53 integer as text", () => {
    const text = numericEdgeTrace();
    expect(() => JSON.parse(text)).toThrow();
    for (const tok of [":NaN", ":Infinity", ":-Infinity", `"viztracer_base_time_ns":${BIG_BASE_TIME_NS}`]) {
      expect(text).toContain(tok);
    }
    expect(BigInt(BIG_BASE_TIME_NS) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
  });
});

describe("streams and archives", () => {
  it("large trace streams to ~target size in bounded chunks, with ~10x gzip ratio", async () => {
    const target = 8 * MiB;
    const raw = countingStream();
    const gz = countingStream();
    await countBytes(
      gzipStream(largeTraceStream({ targetBytes: target }).pipeThrough(raw.stream)).pipeThrough(gz.stream),
    );
    expect(Math.abs(raw.total() - target)).toBeLessThan(2048);
    const ratio = raw.total() / gz.total();
    expect(ratio).toBeGreaterThan(8);
    expect(ratio).toBeLessThan(13);
    // deterministic
    const a = await readAll(largeTraceStream({ targetBytes: 64 * 1024, seed: 3 }));
    const b = await readAll(largeTraceStream({ targetBytes: 64 * 1024, seed: 3 }));
    expect(a).toEqual(b);
    expect(new TextDecoder().decode(a.subarray(0, 16))).toBe('{"traceEvents":[');
    expect(() => JSON.parse(new TextDecoder().decode(a))).not.toThrow();
  });

  it("generators are lazy (pull-based)", async () => {
    let produced = 0;
    const s = generatorToStream(
      (function* () {
        for (;;) {
          produced++;
          yield "x".repeat(1024);
        }
      })(),
    );
    const reader = s.getReader();
    await reader.read();
    expect(produced).toBeLessThan(5);
    await reader.cancel();
  });

  it("gzip bomb is < 1.2 MiB, starts with the traceEvents prefix, and expands past 512 MiB", async () => {
    const bomb = await gzipBombBytes();
    expect(bomb.byteLength).toBeLessThan(1.2 * MiB);
    expect(bomb.subarray(0, 2)).toEqual(new Uint8Array([0x1f, 0x8b]));
    const reader = new Blob([bomb]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
    const first = (await reader.read()).value;
    expect(new TextDecoder().decode(first?.subarray(0, 16))).toBe('{"traceEvents":[');
    let total = first?.byteLength ?? 0;
    while (total <= 512 * MiB) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
    }
    await reader.cancel();
    expect(total).toBeGreaterThan(512 * MiB);
    expect(GZIP_BOMB_EXPANDED_BYTES).toBeGreaterThan(512 * MiB);
  }, 60_000);

  it("non-trace and corrupt gzip behave as described", async () => {
    expect(new TextDecoder().decode(await gunzip(await nonTraceGzip()))).not.toContain("traceEvents");
    const bad = await corruptGzip();
    expect(bad.subarray(0, 2)).toEqual(new Uint8Array([0x1f, 0x8b]));
    await expect(gunzip(bad)).rejects.toThrow();
    expect(notGzipBytes()[0]).not.toBe(0x1f);
  });
});

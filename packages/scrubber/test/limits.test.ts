import { openAsBlob } from "node:fs";
import { MAX_DECOMPRESSED_BYTES_V1 } from "@vt/contracts";
import { gzipBombBytes, MiB } from "@vt/test-fixtures";
import { ensureLargeTraceGz, ensureOversizeRaw } from "@vt/test-fixtures/node";
import { describe, expect, it } from "vitest";
import { inspectTrace, prepareUpload } from "../src";
import { codeOf, fileOf } from "./helpers";

describe("decompression cap (512 MiB)", () => {
  it("aborts a ~1 MiB gzip bomb", async () => {
    const bomb = await gzipBombBytes();
    expect(bomb.length).toBeLessThan(1.2 * MiB);
    const started = Date.now();
    expect(await codeOf(inspectTrace(fileOf(bomb)))).toBe("DECOMPRESSION_LIMIT_EXCEEDED");
    expect(await codeOf(prepareUpload(fileOf(bomb), { scrub: false }))).toBe("DECOMPRESSION_LIMIT_EXCEEDED");
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it("aborts a 600 MiB raw .json", async () => {
    const blob = await openAsBlob(await ensureOversizeRaw());
    expect(blob.size).toBeGreaterThan(MAX_DECOMPRESSED_BYTES_V1);
    expect(await codeOf(inspectTrace(blob))).toBe("DECOMPRESSION_LIMIT_EXCEEDED");
  });
});

const skipLarge = process.env.VT_SKIP_LARGE === "1";

describe.skipIf(skipLarge)("large trace (25 MiB gz / 250 MiB raw)", () => {
  it("inspects and scrubs within bounded memory", { timeout: 600_000 }, async () => {
    const path = await ensureLargeTraceGz();
    const blob = await openAsBlob(path);
    global.gc?.();
    const baseline = process.memoryUsage();
    let peakRss = baseline.rss;
    let peakHeap = baseline.heapUsed;
    const sampler = setInterval(() => {
      const m = process.memoryUsage();
      peakRss = Math.max(peakRss, m.rss);
      peakHeap = Math.max(peakHeap, m.heapUsed);
    }, 20);
    try {
      const t0 = performance.now();
      const info = await inspectTrace(blob);
      const t1 = performance.now();
      const prepared = await prepareUpload(
        blob,
        {
          scrub: true,
          stripSourceCode: true,
          anonymizePathPrefix: { from: info.detectedPathPrefix ?? "/home/alice/proj/", to: "<project>/" },
        },
        { inspect: info },
      );
      const t2 = performance.now();
      const rawMiB = info.decompressedBytes / MiB;
      const mem = (peakRss - baseline.rss) / MiB;
      console.log(
        `[large] raw=${rawMiB.toFixed(0)}MiB gz=${(blob.size / MiB).toFixed(1)}MiB events=${info.eventCount} ` +
          `inspect=${(rawMiB / ((t1 - t0) / 1000)).toFixed(0)}MiB/s rewrite+gzip=${(rawMiB / ((t2 - t1) / 1000)).toFixed(0)}MiB/s ` +
          `rss+${mem.toFixed(0)}MiB heap+${((peakHeap - baseline.heapUsed) / MiB).toFixed(0)}MiB out=${(prepared.compressedBytes / MiB).toFixed(1)}MiB`,
      );
      expect(info.decompressedBytes).toBeGreaterThan(240 * MiB);
      expect(info.eventCount).toBeGreaterThan(1_000_000);
      expect(info.scrubSupported).toBe(true);
      expect(info.detectedPathPrefix).toBe("/home/alice/proj/");
      expect(prepared.isScrubbed).toBe(true);
      expect(prepared.sha256Hex).toMatch(/^[0-9a-f]{64}$/);
      // bounded memory: far below the raw size (250 MiB) -- only the ~25 MiB compressed output is retained
      expect(mem).toBeLessThan(200);
      // spot check the output stays valid and anonymized, via the (cheap) scanner again
      const again = await inspectTrace(new File([prepared.gzippedBlob], "o.gz"));
      expect(again.eventCount).toBe(info.eventCount);
      expect(again.detectedPathPrefix).toBe(null); // paths replaced by "<project>/mod_N.py"
      expect(again.scrubSupported).toBe(true);
    } finally {
      clearInterval(sampler);
    }
  });
});

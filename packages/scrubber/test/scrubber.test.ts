import type { ScrubberResponse } from "@vt/contracts";
import {
  BIG_BASE_TIME_NS,
  combinedLegacyTrace,
  corruptGzip,
  DUMP_RAW_EXPECTED,
  dumpRawTrace,
  gzip,
  LEGACY_V1_EXPECTED,
  legacyTraceV1,
  NON_TRACE_JSON,
  NUMERIC_EDGE_EXPECTED,
  nonTraceGzip,
  numericEdgeTrace,
  SENSITIVE_PATH_PREFIX,
  SMALL_TRACE_EXPECTED,
  smallTraceV2,
  utf8,
} from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import {
  createScrubberWorkerHandler,
  inspectTrace,
  JsonScanner,
  prepareUpload,
  TRACE_KNOWN_KEYS,
  TraceHandler,
  type TraceHandlerOptions,
} from "../src";
import { codeOf, fileOf, gunzipBlob, gzFileOf } from "./helpers";

const ANON = { from: SENSITIVE_PATH_PREFIX, to: "<project>/" };

interface Fns {
  files: Record<string, [string, number]>;
  functions: Record<string, [string, number]>;
}
interface ParsedTrace {
  traceEvents: { ph: string; name: string }[];
  metadata: { viztracer_file_info: Fns };
}

describe("inspect (Pass 1)", () => {
  it("matches the PR #778 metadata.viztracer_* scan, raw and gzipped", async () => {
    for (const file of [fileOf(smallTraceV2()), await gzFileOf(smallTraceV2())]) {
      const r = await inspectTrace(file);
      expect(r).toMatchObject({
        viztracerVersion: "2.0.0",
        hasLegacyTopLevelKeys: false,
        scrubSupported: true,
        overflow: false,
        eventCount: SMALL_TRACE_EXPECTED.eventCount,
        processCount: SMALL_TRACE_EXPECTED.processCount,
        threadCount: SMALL_TRACE_EXPECTED.threadCount,
        hasSourceCode: true,
        sourceFileCount: SMALL_TRACE_EXPECTED.sourceFileCount,
        sourceCodeBytes: SMALL_TRACE_EXPECTED.sourceCodeBytes,
        detectedPathPrefix: SENSITIVE_PATH_PREFIX,
        sensitiveCounts: SMALL_TRACE_EXPECTED.sensitiveCounts,
        wasmWarning: false,
      });
      expect(r.durationMs).toBeCloseTo(SMALL_TRACE_EXPECTED.durationMs, 9);
      expect(r.isGzipped).toBe(file.name.endsWith(".gz"));
    }
  });

  it("handles legacy, dump_raw and numeric-edge traces", async () => {
    const legacy = await inspectTrace(fileOf(legacyTraceV1()));
    expect(legacy).toMatchObject({
      viztracerVersion: LEGACY_V1_EXPECTED.viztracerVersion,
      hasLegacyTopLevelKeys: true,
      scrubSupported: false,
      hasSourceCode: true,
      sourceFileCount: 2,
      sourceCodeBytes: LEGACY_V1_EXPECTED.sourceCodeBytes,
    });
    const raw = await inspectTrace(fileOf(dumpRawTrace()));
    expect(raw).toMatchObject({
      viztracerVersion: null,
      scrubSupported: false,
      hasSourceCode: DUMP_RAW_EXPECTED.hasSourceCode,
      eventCount: DUMP_RAW_EXPECTED.eventCount,
    });
    const num = await inspectTrace(fileOf(numericEdgeTrace()));
    expect(num.eventCount).toBe(NUMERIC_EDGE_EXPECTED.eventCount);
    expect(num.durationMs).toBeCloseTo(NUMERIC_EDGE_EXPECTED.durationMs, 9);
  });

  it("rejects malformed strings in ignored fields, including across chunk boundaries", async () => {
    const makeTrace = (content: string) =>
      `{"traceEvents":[{"ph":"i","name":"end","args":{"log":"${content}"}}],"metadata":{"viztracer_version":"2.0.0"}}`;
    const chunked = (text: string) => {
      const bytes = utf8(text);
      return new (class extends Blob {
        override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
          let i = 0;
          return new ReadableStream({
            pull(controller) {
              if (i === bytes.length) controller.close();
              else {
                controller.enqueue(bytes.slice(i, i + 1));
                i++;
              }
            },
          });
        }
      })([bytes]);
    };
    for (const content of ["bad\\qescape", "bad\\u12zz", "bad\\u123", "bad\nline", "bad\u0001byte"]) {
      const text = makeTrace(content);
      for (const file of [fileOf(text), chunked(text)]) {
        expect(await codeOf(inspectTrace(file)), content).toBe("INVALID_TRACE_JSON");
        expect(await codeOf(prepareUpload(file, { scrub: true, stripSourceCode: true })), content).toBe(
          "INVALID_TRACE_JSON",
        );
      }
    }
    const valid = chunked(makeTrace('\\"\\\\\\/\\b\\f\\n\\r\\t\\u12aF'));
    expect((await inspectTrace(valid)).eventCount).toBe(1);
    expect((await prepareUpload(valid, { scrub: true, stripSourceCode: true })).isScrubbed).toBe(true);
  });

  it("reports the documented error codes", async () => {
    expect(await codeOf(inspectTrace(fileOf(await corruptGzip())))).toBe("INVALID_GZIP");
    expect(await codeOf(inspectTrace(fileOf(await nonTraceGzip())))).toBe("INVALID_TRACE_JSON");
    expect(await codeOf(inspectTrace(fileOf(NON_TRACE_JSON)))).toBe("INVALID_TRACE_JSON");
    expect(await codeOf(inspectTrace(fileOf(smallTraceV2().slice(0, -20))))).toBe("INVALID_TRACE_JSON");
    expect(await codeOf(inspectTrace(fileOf(`${smallTraceV2()} {}`)))).toBe("INVALID_TRACE_JSON");
  });
});

describe("gate", () => {
  it("rejects scrubbing legacy / unversioned / combined-legacy traces but passes them through unscrubbed", async () => {
    for (const text of [legacyTraceV1(), dumpRawTrace(), combinedLegacyTrace()]) {
      const raw = fileOf(text);
      for (const options of [
        { scrub: true as const, stripSourceCode: true },
        { scrub: true as const, stripSourceCode: false, anonymizePathPrefix: ANON },
      ]) {
        expect(await codeOf(prepareUpload(raw, options))).toBe("UNSUPPORTED_VERSION_FOR_SCRUB");
      }
      // raw .json gets gzipped
      const a = await prepareUpload(raw, { scrub: false });
      expect(await gunzipBlob(a.gzippedBlob)).toBe(text);
      expect(a.isScrubbed).toBe(false);
      expect(a.hasSourceCode).toBe(text !== dumpRawTrace());
      // .json.gz is passed through byte for byte
      const gzBytes = await gzip(text);
      const b = await prepareUpload(fileOf(gzBytes), { scrub: false });
      expect(new Uint8Array(await b.gzippedBlob.arrayBuffer())).toEqual(gzBytes);
      expect(b.sha256Hex).toMatch(/^[0-9a-f]{64}$/);
      expect(b.compressedBytes).toBe(gzBytes.length);
    }
  });

  it("builds a schema-valid summary", async () => {
    const r = await prepareUpload(fileOf(smallTraceV2()), { scrub: false });
    expect(r.summary).toEqual({
      eventCount: 13,
      durationMs: expect.any(Number),
      processCount: 1,
      threadCount: 2,
      viztracerVersion: "2.0.0",
      overflow: false,
    });
  });
});

describe("rewrite (Pass 2)", () => {
  it("anonymizes all 4 targets and keeps functions -> files resolvable", async () => {
    const r = await prepareUpload(await gzFileOf(smallTraceV2()), {
      scrub: true,
      stripSourceCode: false,
      anonymizePathPrefix: ANON,
    });
    expect(r.isScrubbed).toBe(true);
    expect(r.hasSourceCode).toBe(true);
    const out = JSON.parse(await gunzipBlob(r.gzippedBlob)) as ParsedTrace;
    const { files, functions } = out.metadata.viztracer_file_info;
    const xNames = out.traceEvents.filter((e) => e.ph === "X").map((e) => e.name);
    for (const target of [
      xNames,
      Object.keys(files),
      Object.keys(functions),
      Object.values(functions).map((f) => f[0]),
    ]) {
      expect(target.length).toBeGreaterThan(0);
      for (const t of target) expect(t).not.toContain(SENSITIVE_PATH_PREFIX);
    }
    expect(Object.keys(files).sort()).toEqual(["<project>/app.py", "<project>/util.py"]);
    for (const [p] of Object.values(functions)) expect(files[p]).toBeDefined();
    expect(xNames).toContain("main (<project>/app.py:4)");
    expect(Object.keys(functions)).toContain("main (<project>/app.py:4)");
    // source text is kept; free-form print/logging strings are documented as untouched
    expect(files["<project>/app.py"]?.[0]).toContain("def main");
    expect(
      out.traceEvents.some((e) => e.name.startsWith("print - ") && e.name.includes(SENSITIVE_PATH_PREFIX)),
    ).toBe(true);
  });

  it("detects and anonymizes paths with parenthesized directories in all four targets", async () => {
    const prefix = "/home/test/project (copy)/";
    const paths = [`${prefix}unit.py`, `${prefix}a (b)/nested.py`];
    const names = paths.map((path, i) => `f (${path}:${i + 7})`);
    const events = names.map((name) => ({ ph: "X", name }));
    const eventOnly = JSON.stringify({ traceEvents: events });
    expect((await inspectTrace(fileOf(eventOnly))).detectedPathPrefix).toBe(prefix);

    const files = Object.fromEntries(paths.map((path) => [path, ["source", 1]]));
    const functions = Object.fromEntries(names.map((name, i) => [name, [paths[i], i + 7]]));
    const text = JSON.stringify({
      traceEvents: events,
      metadata: { viztracer_version: "2.0.0", viztracer_file_info: { files, functions } },
    });
    for (const from of ["/home/test/", prefix]) {
      const result = await prepareUpload(fileOf(text), {
        scrub: true,
        stripSourceCode: false,
        anonymizePathPrefix: { from, to: "<project>/" },
      });
      const out = JSON.parse(await gunzipBlob(result.gzippedBlob)) as ParsedTrace;
      const info = out.metadata.viztracer_file_info;
      for (const [i, path] of paths.entries()) {
        const rewrittenPath = `<project>/${path.slice(from.length)}`;
        const rewrittenName = `f (${rewrittenPath}:${i + 7})`;
        expect(out.traceEvents[i]?.name).toBe(rewrittenName);
        expect(Object.keys(info.functions)).toContain(rewrittenName);
        expect(Object.keys(info.files)).toContain(rewrittenPath);
        expect(info.functions[rewrittenName]).toEqual([rewrittenPath, i + 7]);
      }
    }
  });

  it("strips source code (files -> {}) and reports hasSourceCode=false", async () => {
    const r = await prepareUpload(fileOf(smallTraceV2()), { scrub: true, stripSourceCode: true });
    expect(r.hasSourceCode).toBe(false);
    const text = await gunzipBlob(r.gzippedBlob);
    const out = JSON.parse(text) as ParsedTrace;
    expect(out.metadata.viztracer_file_info.files).toEqual({});
    expect(text).not.toContain("def compute");
    const again = await inspectTrace(new File([r.gzippedBlob], "x.gz"));
    expect(again.hasSourceCode).toBe(false);
    expect(again.eventCount).toBe(13);
    expect(again.scrubSupported).toBe(true);
  });

  it("re-encodes escaped / non-ASCII paths correctly", async () => {
    const weird = '/home/alice/proj/é "q" \\b\u{1f600}.py';
    const name = `f (${weird}:3)`;
    const trace = JSON.stringify({
      traceEvents: [{ pid: 1, tid: 1, ts: 1, dur: 2, name, ph: "X", cat: "FEE" }],
      metadata: {
        viztracer_version: "2.0.0",
        viztracer_file_info: { files: { [weird]: ["x = 1\n", 1] }, functions: { [name]: [weird, 3] } },
      },
    });
    const r = await prepareUpload(fileOf(trace), {
      scrub: true,
      stripSourceCode: false,
      anonymizePathPrefix: ANON,
    });
    const out = JSON.parse(await gunzipBlob(r.gzippedBlob)) as ParsedTrace;
    const want = '<project>/é "q" \\b\u{1f600}.py';
    expect(out.traceEvents[0]?.name).toBe(`f (${want}:3)`);
    expect(Object.keys(out.metadata.viztracer_file_info.files)).toEqual([want]);
    expect(out.metadata.viztracer_file_info.functions[`f (${want}:3)`]).toEqual([want, 3]);
  });

  it("is chunk-boundary independent (every split offset and 1-byte chunks)", async () => {
    const weird = '/home/alice/proj/é\\"\u{1f600}.py';
    const withUnicode = smallTraceV2().replace(
      "builtins.len",
      `g (${JSON.stringify(weird).slice(1, -1)}:9) \\u00e9 é \u{1f600} \\ud83d\\ude00`,
    );
    const variants: TraceHandlerOptions[] = [
      { collect: false, anonymize: ANON },
      { collect: false, stripSourceCode: true, anonymize: ANON },
      { collect: false, stripSourceCode: true },
    ];
    for (const text of [withUnicode, numericEdgeTrace()]) {
      const bytes = utf8(text);
      for (const opts of variants) {
        const run = (chunks: Uint8Array[]): string => {
          const sc = new JsonScanner(new TraceHandler(opts), true, TRACE_KNOWN_KEYS);
          const outs = chunks.map((c) => sc.process(c).slice());
          sc.finish();
          return Buffer.concat(outs).toString("utf8");
        };
        const whole = run([bytes]);
        for (let at = 1; at < bytes.length; at++) {
          expect(run([bytes.subarray(0, at), bytes.subarray(at)]), `split at ${at}`).toBe(whole);
        }
        expect(run(Array.from(bytes, (_, i) => bytes.subarray(i, i + 1)))).toBe(whole);
      }
      // inspect stats are split-independent too
      const stat = (chunks: Uint8Array[]) => {
        const h = new TraceHandler({ collect: true });
        const sc = new JsonScanner(h, false, TRACE_KNOWN_KEYS);
        for (const c of chunks) sc.process(c);
        sc.finish();
        return h.finalStats();
      };
      expect(stat(Array.from(bytes, (_, i) => bytes.subarray(i, i + 1)))).toEqual(stat([bytes]));
    }
  });

  it("keeps NaN / Infinity / -Infinity / int64 literals bit-for-bit", async () => {
    const text = numericEdgeTrace();
    expect(text).toContain(`"viztracer_base_time_ns":${BIG_BASE_TIME_NS}`);
    // no-op rewrite (prefix never matches): output must be byte-identical
    const noop = await prepareUpload(fileOf(text), {
      scrub: true,
      stripSourceCode: false,
      anonymizePathPrefix: { from: "/does/not/exist/", to: "x/" },
    });
    expect(await gunzipBlob(noop.gzippedBlob)).toBe(text);
    // real rewrite: literals untouched
    const r = await prepareUpload(await gzFileOf(text), {
      scrub: true,
      stripSourceCode: true,
      anonymizePathPrefix: ANON,
    });
    const out = await gunzipBlob(r.gzippedBlob);
    expect(out).toContain('"loss":NaN');
    expect(out).toContain('"loss":Infinity,"gain":-Infinity');
    expect(out).toContain(`"viztracer_base_time_ns":${BIG_BASE_TIME_NS},`);
    expect(out).not.toContain(`${SENSITIVE_PATH_PREFIX}app.py:`);
  });
});

describe("worker RPC", () => {
  it("dispatches INSPECT / PREPARE_UPLOAD, maps errors and honours CANCEL", async () => {
    const handle = createScrubberWorkerHandler();
    const msgs: ScrubberResponse[] = [];
    const post = (r: ScrubberResponse) => msgs.push(r);
    await handle({ id: "1", type: "INSPECT", file: fileOf(smallTraceV2()) }, post);
    await handle(
      {
        id: "2",
        type: "PREPARE_UPLOAD",
        file: fileOf(legacyTraceV1()),
        options: { scrub: true, stripSourceCode: true },
      },
      post,
    );
    await handle(
      {
        id: "3",
        type: "PREPARE_UPLOAD",
        file: fileOf(smallTraceV2()),
        options: { scrub: true, stripSourceCode: true },
      },
      post,
    );
    expect(msgs.find((m) => m.id === "1" && m.type === "INSPECT_OK")).toBeDefined();
    expect(msgs.find((m) => m.id === "2" && m.type !== "PROGRESS")).toMatchObject({
      type: "ERROR",
      code: "UNSUPPORTED_VERSION_FOR_SCRUB",
    });
    expect(msgs.find((m) => m.id === "3" && m.type === "PREPARE_OK")).toBeDefined();
    expect(msgs.some((m) => m.type === "PROGRESS" && m.phase === "hashing")).toBe(true);

    const raw = fileOf(smallTraceV2());
    for (const file of [raw, await gzFileOf(smallTraceV2())]) {
      await handle({ id: "limited", type: "INSPECT", file, limit: raw.size - 1 }, post);
      expect(msgs.find((m) => m.id === "limited" && m.type !== "PROGRESS")).toMatchObject({
        type: "ERROR",
        code: "DECOMPRESSION_LIMIT_EXCEEDED",
        message: `This trace is larger than the ${(raw.size - 1) / (1024 * 1024)} MB limit for uncompressed traces.`,
      });
      msgs.length = 0;
      await handle({ id: "exact", type: "INSPECT", file, limit: raw.size }, post);
      expect(msgs.find((m) => m.id === "exact" && m.type === "INSPECT_OK")).toBeDefined();
    }

    const pending = handle({ id: "4", type: "INSPECT", file: fileOf(smallTraceV2()) }, post);
    await handle({ id: "c", type: "CANCEL", idToCancel: "4" }, post);
    await pending;
    expect(msgs.find((m) => m.id === "4" && m.type !== "PROGRESS")).toMatchObject({
      type: "ERROR",
      message: "CANCELLED",
    });
  });
});

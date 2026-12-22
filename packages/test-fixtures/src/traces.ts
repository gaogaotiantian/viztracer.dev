// Deterministic VizTracer trace fixtures (small ones as text). Modeled on VizTracer PR #773/#778 output
// (`git show c05b384:src/viztracer/report_builder.py`, `snaptrace.c`): top-level `traceEvents` first, then `metadata`.
// All "alice" paths are intentionally sensitive so scrubber tests can assert full removal.

import { utf8 } from "./bytes";

export const SENSITIVE_PATH_PREFIX = "/home/alice/proj/";
/** Raw token written as `metadata.viztracer_base_time_ns` in the numeric-edge trace (> 2^53). */
export const BIG_BASE_TIME_NS = "1734567890123456789";

const APP_PY = `import util


def main(x):
    value = util.compute(x)
    print("result", value)
    return value + 1


if __name__ == "__main__":
    main(3)
`;
const UTIL_PY = `def compute(x):
    return helper(x) * 2


def helper(x):
    return x + 1
`;

const FILES: Record<string, string> = {
  [`${SENSITIVE_PATH_PREFIX}app.py`]: APP_PY,
  [`${SENSITIVE_PATH_PREFIX}util.py`]: UTIL_PY,
};
const lines = (s: string): number => s.split("\n").length - 1;

/** `[eventName, path, line]` — real VizTracer event names are `<func> (<abs path>:<line>)`. */
const FUNCTIONS: [string, string, number][] = [
  [`main (${SENSITIVE_PATH_PREFIX}app.py:4)`, `${SENSITIVE_PATH_PREFIX}app.py`, 4],
  [`compute (${SENSITIVE_PATH_PREFIX}util.py:1)`, `${SENSITIVE_PATH_PREFIX}util.py`, 1],
  [`helper (${SENSITIVE_PATH_PREFIX}util.py:5)`, `${SENSITIVE_PATH_PREFIX}util.py`, 5],
];
const [MAIN, COMPUTE, HELPER] = FUNCTIONS.map((f) => f[0]) as [string, string, string];

const PID = 4242;

function fileInfo(): {
  files: Record<string, [string, number]>;
  functions: Record<string, [string, number]>;
} {
  const files: Record<string, [string, number]> = {};
  for (const [p, src] of Object.entries(FILES)) files[p] = [src, lines(src)];
  const functions: Record<string, [string, number]> = {};
  for (const [name, p, line] of FUNCTIONS) functions[name] = [p, line];
  return { files, functions };
}

function baseEvents(opts: { nanLike?: boolean } = {}): unknown[] {
  return [
    { ph: "M", pid: PID, tid: PID, name: "process_name", args: { name: "MainProcess" } },
    { ph: "M", pid: PID, tid: PID, name: "process_sort_index", args: { sort_index: PID } },
    { ph: "M", pid: PID, tid: PID, name: "thread_name", args: { name: "MainThread" } },
    { ph: "M", pid: PID, tid: PID + 1, name: "thread_name", args: { name: "worker-1" } },
    {
      pid: PID,
      tid: PID,
      ts: 1000.5,
      dur: 900.25,
      name: MAIN,
      ph: "X",
      cat: "FEE",
      args: { func_args: { x: "3" }, return_value: "7" },
    },
    {
      pid: PID,
      tid: PID,
      ts: 1100.0,
      dur: 400.5,
      name: COMPUTE,
      ph: "X",
      cat: "FEE",
      args: { func_args: { x: "3" }, return_value: "8" },
    },
    { pid: PID, tid: PID, ts: 1200.125, dur: 100.0, name: HELPER, ph: "X", cat: "FEE" },
    { pid: PID, tid: PID, ts: 1300.0, dur: 5.5, name: "builtins.len", ph: "X", cat: "FEE" },
    // print / logging / audit instant events (names exactly as VizTracer builds them)
    {
      pid: PID,
      tid: PID,
      ts: 1500.0,
      ph: "i",
      cat: "INSTANT",
      name: `print - reading ${SENSITIVE_PATH_PREFIX}data.txt\n`,
      args: null,
      s: "g",
    },
    {
      pid: PID,
      tid: PID,
      ts: 1600.0,
      ph: "i",
      cat: "INSTANT",
      name: `logging - INFO user=alice token=s3cr3t path=${SENSITIVE_PATH_PREFIX}x`,
      args: null,
      s: "p",
    },
    {
      pid: PID,
      tid: PID,
      ts: 1700.0,
      ph: "i",
      cat: "INSTANT",
      name: "open",
      args: { args: [`${SENSITIVE_PATH_PREFIX}data.txt`, "r", "524288"] },
      s: "g",
    },
    {
      pid: PID,
      tid: PID + 1,
      ts: 1800.0,
      ph: "C",
      name: "counter",
      args: { loss: opts.nanLike ? "__NAN__" : 0.25 },
    },
    { pid: PID, tid: PID + 1, ts: 1900.0, dur: 50.0, name: HELPER, ph: "X", cat: "FEE" },
  ];
}

export interface TraceExpected {
  eventCount: number;
  processCount: number;
  threadCount: number;
  /** (max(ts+dur) − min(ts)) / 1000 over timed events */
  durationMs: number;
  hasSourceCode: boolean;
  sourceFileCount: number;
  /** Sum of UTF-8 byte lengths of the embedded sources */
  sourceCodeBytes: number;
  detectedPathPrefix: string | null;
  sensitiveCounts: { funcArgs: number; returnValue: number; print: number; logging: number; audit: number };
  viztracerVersion: string | null;
}

const SOURCE_BYTES = Object.values(FILES).reduce((n, s) => n + utf8(s).byteLength, 0);

/** Expected inspect values for {@link smallTraceV2} / {@link combinedLegacyTrace} / {@link numericEdgeTrace}. */
export const SMALL_TRACE_EXPECTED: TraceExpected = {
  eventCount: 13,
  processCount: 1,
  threadCount: 2,
  durationMs: (1950.0 - 1000.5) / 1000,
  hasSourceCode: true,
  sourceFileCount: 2,
  sourceCodeBytes: SOURCE_BYTES,
  detectedPathPrefix: SENSITIVE_PATH_PREFIX,
  sensitiveCounts: { funcArgs: 2, returnValue: 2, print: 1, logging: 1, audit: 1 },
  viztracerVersion: "2.0.0",
};

function assemble(parts: {
  events: unknown[];
  metadata?: unknown;
  topLevel?: Record<string, unknown>;
}): string {
  let out = `{"traceEvents":${JSON.stringify(parts.events)}`;
  if (parts.metadata !== undefined) out += `,"metadata":${JSON.stringify(parts.metadata)}`;
  for (const [k, v] of Object.entries(parts.topLevel ?? {}))
    out += `,${JSON.stringify(k)}:${JSON.stringify(v)}`;
  return `${out}}`;
}

/** VizTracer >= 2.0.0 (PR #773/#778): flat `metadata.viztracer_*`, source + every sensitive event kind. */
export function smallTraceV2(): string {
  return assemble({
    events: baseEvents(),
    metadata: {
      viztracer_version: "2.0.0",
      viztracer_overflow: false,
      viztracer_base_time_ns: 1734567890123,
      viztracer_sync_marker: 1000.5,
      viztracer_file_info: fileInfo(),
    },
  });
}

/** VizTracer 1.1.1: top-level `file_info` + `viztracer_metadata`, no `metadata`. */
export function legacyTraceV1(): string {
  return assemble({
    events: baseEvents(),
    topLevel: {
      viztracer_metadata: { version: "1.1.1", overflow: false },
      file_info: fileInfo(),
    },
  });
}

/** `metadata.viztracer_version = 2.0.0` AND legacy top-level `file_info`/`viztracer_metadata` (scrub must reject). */
export function combinedLegacyTrace(): string {
  return assemble({
    events: baseEvents(),
    metadata: {
      viztracer_version: "2.0.0",
      viztracer_overflow: false,
      viztracer_base_time_ns: 1734567890123,
      viztracer_file_info: fileInfo(),
    },
    topLevel: {
      viztracer_metadata: { version: "1.1.1", overflow: false },
      file_info: fileInfo(),
    },
  });
}

/** `dump_raw`-style: metadata present but NO `viztracer_version` and no file info. */
export function dumpRawTrace(): string {
  return assemble({
    events: baseEvents().filter((e) => (e as { ph: string }).ph !== "C"),
    metadata: { viztracer_overflow: false, viztracer_base_time_ns: 1734567890123 },
  });
}

/**
 * Numeric edge cases that `JSON.parse` cannot round-trip: raw `NaN`, `Infinity`, `-Infinity` tokens (as Python's
 * `json.dumps` emits) and `viztracer_base_time_ns` = 1734567890123456789 (> 2^53). Valid VizTracer 2.0.0 otherwise.
 * Tokens appear verbatim in the text; assert with `text.includes(...)`.
 */
export function numericEdgeTrace(): string {
  const events = baseEvents({ nanLike: true });
  events.push({
    pid: PID,
    tid: PID + 1,
    ts: 2000.0,
    ph: "C",
    name: "counter",
    args: { loss: "__INF__", gain: "__NINF__" },
  });
  const text = assemble({
    events,
    metadata: {
      viztracer_version: "2.0.0",
      viztracer_overflow: false,
      viztracer_base_time_ns: "__BIGINT__",
      viztracer_sync_marker: 1000.5,
      viztracer_file_info: fileInfo(),
    },
  });
  return text
    .replace('"__NAN__"', "NaN")
    .replace('"__INF__"', "Infinity")
    .replace('"__NINF__"', "-Infinity")
    .replace('"__BIGINT__"', BIG_BASE_TIME_NS);
}

/** Valid gzip content that is not a trace: plain text. */
export const NON_TRACE_TEXT = "this is definitely not a viztracer report\n";
/** JSON object without `traceEvents`. */
export const NON_TRACE_JSON = '{"hello":"world","items":[1,2,3]}';

/** {@link numericEdgeTrace} has one extra timed counter event (ts 2000). */
export const NUMERIC_EDGE_EXPECTED: TraceExpected = {
  ...SMALL_TRACE_EXPECTED,
  eventCount: 14,
  durationMs: (2000.0 - 1000.5) / 1000,
};

/** {@link legacyTraceV1}: no `metadata.viztracer_version` (version lives in top-level `viztracer_metadata`). */
export const LEGACY_V1_EXPECTED: TraceExpected = { ...SMALL_TRACE_EXPECTED, viztracerVersion: null };

/** {@link dumpRawTrace}: counter event removed, no source, no version. */
export const DUMP_RAW_EXPECTED: TraceExpected = {
  ...SMALL_TRACE_EXPECTED,
  eventCount: 12,
  hasSourceCode: false,
  sourceFileCount: 0,
  sourceCodeBytes: 0,
  viztracerVersion: null,
};

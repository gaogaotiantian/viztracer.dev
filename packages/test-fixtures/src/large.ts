// Streaming generators for large traces. Pull-based: memory stays O(chunk) regardless of target size.

import { generatorToStream, gzipStream, KiB, MiB } from "./bytes";
import { createRng } from "./rng";
import { BIG_BASE_TIME_NS, SENSITIVE_PATH_PREFIX } from "./traces";

export interface LargeTraceOptions {
  /** Approximate raw (uncompressed) size in bytes; the output is within a few KiB of it. */
  targetBytes: number;
  seed?: number;
  /** Emit a PR #773-style `metadata` block at the end (default true). */
  withMetadata?: boolean;
}

const HEAD = `{"traceEvents":[{"ph":"M","pid":1,"tid":1,"name":"process_name","args":{"name":"MainProcess"}},{"ph":"M","pid":1,"tid":1,"name":"thread_name","args":{"name":"MainThread"}},`;
const CHUNK_TARGET = 256 * KiB;

function* largeTraceChunks(opts: LargeTraceOptions): Generator<string> {
  const rng = createRng(opts.seed ?? 1);
  // Entropy tuned so gzip ratio ≈ 10× (250 MiB raw ≈ 25 MiB gz): quarter-µs timestamps, 128 distinct names, 2 tids.
  const names = Array.from(
    { length: 128 },
    (_, i) => `fn_${i} (${SENSITIVE_PATH_PREFIX}mod_${i % 32}.py:${10 + i * 3})`,
  );
  const footer =
    opts.withMetadata === false
      ? "]}"
      : `{"ph":"i","pid":1,"tid":1,"ts":0,"s":"g","name":"end"}],"metadata":{"viztracer_version":"2.0.0","viztracer_overflow":false,"viztracer_base_time_ns":${BIG_BASE_TIME_NS},"viztracer_file_info":{"files":{},"functions":{}}}}`;
  yield HEAD;
  let written = HEAD.length;
  let ts = 1_000_000;
  const budget = opts.targetBytes - footer.length;
  while (written < budget) {
    const parts: string[] = [];
    let size = 0;
    while (size < CHUNK_TARGET && written + size < budget) {
      ts += rng.int(400) * 0.25;
      const ev = `{"pid":1,"tid":${1 + rng.int(2)},"ts":${ts.toFixed(3)},"dur":${(rng.int(20000) * 0.25).toFixed(3)},"name":"${rng.pick(names)}","ph":"X","cat":"FEE"},`;
      parts.push(ev);
      size += ev.length;
    }
    written += size;
    yield parts.join("");
  }
  yield footer;
}

/** Raw (uncompressed) valid VizTracer-shaped JSON of ≈ `targetBytes`, as a pull-based stream. */
export function largeTraceStream(opts: LargeTraceOptions): ReadableStream<Uint8Array> {
  return generatorToStream(largeTraceChunks(opts));
}

/** Same trace, gzip-compressed on the fly (≈ 10× smaller). */
export function largeTraceGzipStream(opts: LargeTraceOptions): ReadableStream<Uint8Array> {
  return gzipStream(largeTraceStream(opts));
}

/** 250 MiB raw ≈ 25 MiB gz (PLAN §17.1 (f)). */
export const LARGE_TRACE_RAW_BYTES = 250 * MiB;
/** Raw `.json` over the 512 MiB decompressed cap (PLAN §17.1 (e)). */
export const OVERSIZE_RAW_BYTES = 600 * MiB;
/** The 600 MiB raw trace as a stream (valid JSON prefix, valid structure; only the size is wrong). */
export function oversizeRawTraceStream(): ReadableStream<Uint8Array> {
  return largeTraceStream({ targetBytes: OVERSIZE_RAW_BYTES, seed: 7 });
}

/** Bytes a gzip bomb expands to (> 512 MiB cap). */
export const GZIP_BOMB_EXPANDED_BYTES = 700 * MiB;

function* bombChunks(): Generator<string> {
  yield '{"traceEvents":[';
  const block = " ".repeat(MiB);
  for (let written = 16; written < GZIP_BOMB_EXPANDED_BYTES; written += MiB) yield block;
}

/** Stream of the bomb's expanded content (starts with `{"traceEvents":[` then whitespace). */
export function gzipBombExpandedStream(): ReadableStream<Uint8Array> {
  return generatorToStream(bombChunks());
}

/** Gzip bomb stream (~0.7 MiB compressed, expands to 700 MiB). Prefer {@link gzipBombBytes} for the cached bytes. */
export function gzipBombStream(): ReadableStream<Uint8Array> {
  return gzipStream(gzipBombExpandedStream());
}

let bombCache: Promise<Uint8Array<ArrayBuffer>> | undefined;
/** The bomb as bytes (< 1.2 MiB; generated once per process, takes a few seconds the first time). */
export function gzipBombBytes(): Promise<Uint8Array<ArrayBuffer>> {
  bombCache ??= (async () => {
    const chunks: Uint8Array[] = [];
    const reader = gzipBombStream().getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  })();
  return bombCache;
}

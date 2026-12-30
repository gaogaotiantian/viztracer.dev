import {
  type InspectResult,
  MAX_DECOMPRESSED_BYTES_V1,
  type PrepareOptions,
  type PrepareResult,
  sha256Hex,
  type TraceSummaryMeta,
  TraceSummaryMetaSchema,
} from "@vt/contracts";
import { ScrubberError } from "./errors";
import { inspectTrace } from "./inspect";
import { rawLimitError } from "./limit";
import { JsonScanner } from "./scanner";
import { makeProgress, openTraceSource, type ProgressFn } from "./source";
import { TRACE_KNOWN_KEYS, TraceHandler } from "./trace-handler";

export interface PrepareRuntimeOptions {
  onProgress?: ProgressFn | undefined;
  signal?: AbortSignal | undefined;
  /** Raw upload limit, checked again on the rewritten trace: a new name can be longer than the folder it replaces. */
  limit?: number | undefined;
  /** Result of a previous `inspectTrace(file)` of the same file; skips Pass 1. */
  inspect?: InspectResult | undefined;
}

/** SHA-256 of the final gzip uses SubtleCrypto over the output Blob; refuse absurd sizes (tier caps are far below). */
const MAX_HASHABLE_BYTES = 256 * 1024 * 1024;
const VERSION_RE = /^[0-9a-zA-Z._+-]{1,32}$/;

const clamp = (n: number, max: number): number => Math.max(0, Math.min(max, n));

export function buildSummary(r: InspectResult): TraceSummaryMeta {
  return TraceSummaryMetaSchema.parse({
    eventCount: Math.floor(clamp(r.eventCount, 500_000_000)),
    durationMs: clamp(r.durationMs, 86_400_000),
    processCount: Math.floor(clamp(r.processCount, 100_000)),
    threadCount: Math.floor(clamp(r.threadCount, 100_000)),
    viztracerVersion:
      r.viztracerVersion !== null && VERSION_RE.test(r.viztracerVersion) ? r.viztracerVersion : null,
    overflow: r.overflow,
  });
}

/** Gate + Pass 2: produce the gzipped upload body, its SHA-256 and summary. */
export async function prepareUpload(
  file: Blob,
  options: PrepareOptions,
  opts: PrepareRuntimeOptions = {},
): Promise<PrepareResult> {
  let inspect = opts.inspect;
  if (inspect === undefined || inspect.originalBytes !== file.size) {
    inspect = await inspectTrace(file, { onProgress: opts.onProgress, signal: opts.signal });
  }
  const summary = buildSummary(inspect);

  let blob: Blob;
  let hasSourceCode = inspect.hasSourceCode;
  let isScrubbed = false;

  if (!options.scrub) {
    // Pass-through: untouched gzip, or raw JSON that only needs compressing.
    blob = inspect.isGzipped
      ? file.slice(0, file.size, "application/gzip")
      : await pass2(await withoutBom(file), null, opts);
  } else {
    if (!inspect.scrubSupported) {
      throw new ScrubberError(
        "UNSUPPORTED_VERSION_FOR_SCRUB",
        "Scrubbing requires VizTracer 2.0.0 or newer. Upgrade VizTracer and record a new trace.",
      );
    }
    const { stripSourceCode, anonymizePaths } = options;
    if (!stripSourceCode && !anonymizePaths) {
      blob = inspect.isGzipped
        ? file.slice(0, file.size, "application/gzip")
        : await pass2(await withoutBom(file), null, opts);
    } else {
      const handler = new TraceHandler({
        collect: false,
        stripSourceCode,
        anonymizePaths,
        projectPath: inspect.detectedPathPrefix,
      });
      blob = await pass2(file, handler, opts);
      isScrubbed = true;
      if (stripSourceCode) hasSourceCode = false;
    }
  }

  opts.onProgress?.("hashing", 0);
  if (blob.size > MAX_HASHABLE_BYTES) {
    throw new ScrubberError("VALIDATION_ERROR", "Compressed trace is too large to prepare for upload.");
  }
  const sha = await sha256Hex(await blob.arrayBuffer());
  opts.onProgress?.("hashing", 100);
  return {
    gzippedBlob: blob,
    compressedBytes: blob.size,
    sha256Hex: sha,
    hasSourceCode,
    isScrubbed,
    summary,
  };
}

/** Perfetto cannot open JSON that starts with a UTF-8 byte order mark. (The rewriter already leaves it out.) */
async function withoutBom(file: Blob): Promise<Blob> {
  const [a, b, c] = new Uint8Array(await file.slice(0, 3).arrayBuffer());
  return a === 0xef && b === 0xbb && c === 0xbf ? file.slice(3) : file;
}

/**
 * Stream the trace through the (optional) rewriter into `CompressionStream("gzip")`. Memory stays bounded by the
 * chunk size plus the *compressed* output (kept as Blob parts); the raw trace is never materialised.
 */
async function pass2(file: Blob, handler: TraceHandler | null, opts: PrepareRuntimeOptions): Promise<Blob> {
  const src = await openTraceSource(file, { signal: opts.signal });
  const scanner = handler === null ? null : new JsonScanner(handler, true, TRACE_KNOWN_KEYS);
  const tick = makeProgress(opts.onProgress, scanner === null ? "compressing" : "rewriting", src);
  const gz = new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;
  const writer = gz.writable.getWriter();
  const parts: Uint8Array[] = [];
  const limit = Math.min(opts.limit ?? MAX_DECOMPRESSED_BYTES_V1, MAX_DECOMPRESSED_BYTES_V1);
  let bytesOut = 0;
  const collecting = (async () => {
    const reader = gz.readable.getReader();
    for (;;) {
      const r = await reader.read();
      if (r.done) return;
      parts.push(r.value);
    }
  })();
  collecting.catch(() => undefined);
  try {
    for (;;) {
      const chunk = await src.read();
      if (chunk === null) break;
      const out = scanner === null ? chunk : scanner.process(chunk);
      bytesOut += out.length;
      if (bytesOut > limit) throw rawLimitError(limit);
      if (out.length > 0) await writer.write(out);
      tick();
    }
    scanner?.finish();
    opts.onProgress?.("compressing", 0);
    await writer.close();
    await collecting;
    opts.onProgress?.("compressing", 100);
  } catch (e) {
    await writer.abort(e).catch(() => undefined);
    throw e;
  } finally {
    await src.close();
  }
  return new Blob(parts as unknown as ConstructorParameters<typeof Blob>[0], { type: "application/gzip" });
}

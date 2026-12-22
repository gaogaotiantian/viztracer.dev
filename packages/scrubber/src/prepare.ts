import {
  type InspectResult,
  type PrepareOptions,
  type PrepareResult,
  sha256Hex,
  type TraceSummaryMeta,
  TraceSummaryMetaSchema,
} from "@vt/contracts";
import { ScrubberError } from "./errors";
import { inspectTrace } from "./inspect";
import { JsonScanner } from "./scanner";
import { makeProgress, openTraceSource, type ProgressFn } from "./source";
import { TRACE_KNOWN_KEYS, TraceHandler } from "./trace-handler";

export interface PrepareRuntimeOptions {
  onProgress?: ProgressFn | undefined;
  signal?: AbortSignal | undefined;
  /** Result of a previous `inspectTrace(file)` of the same file; skips Pass 1. */
  inspect?: InspectResult | undefined;
}

/** SHA-256 of the final gzip uses SubtleCrypto over the output Blob; refuse absurd sizes (tier caps are 25 MiB). */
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

function validateOptions(options: PrepareOptions): void {
  if (!options.scrub) return;
  const a = options.anonymizePathPrefix;
  if (a !== undefined) {
    if (typeof a.from !== "string" || typeof a.to !== "string" || a.from.length === 0) {
      throw new ScrubberError(
        "VALIDATION_ERROR",
        "anonymizePathPrefix needs a non-empty `from` and a `to` string.",
      );
    }
    if (a.from.length > 4096 || a.to.length > 4096) {
      throw new ScrubberError("VALIDATION_ERROR", "anonymizePathPrefix is too long.");
    }
  }
}

/** Gate + Pass 2: produce the gzipped upload body, its SHA-256 and summary. */
export async function prepareUpload(
  file: Blob,
  options: PrepareOptions,
  opts: PrepareRuntimeOptions = {},
): Promise<PrepareResult> {
  validateOptions(options);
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
      : await pass2(file, null, null, opts);
  } else {
    if (!inspect.scrubSupported) {
      throw new ScrubberError(
        "UNSUPPORTED_VERSION_FOR_SCRUB",
        inspect.hasLegacyTopLevelKeys
          ? "This trace contains legacy top-level file_info/viztracer_metadata keys and cannot be scrubbed. Re-record it with VizTracer >= 2.0.0."
          : "Scrubbing needs a trace recorded by VizTracer >= 2.0.0. Upgrade VizTracer and re-record.",
      );
    }
    const anonymize = options.anonymizePathPrefix;
    const strip = options.stripSourceCode;
    if (!strip && anonymize === undefined) {
      blob = inspect.isGzipped
        ? file.slice(0, file.size, "application/gzip")
        : await pass2(file, null, null, opts);
    } else {
      const handler = new TraceHandler({ collect: false, stripSourceCode: strip, anonymize });
      blob = await pass2(file, handler, anonymize ?? null, opts);
      isScrubbed = true;
      if (strip) hasSourceCode = false;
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

/**
 * Stream the trace through the (optional) rewriter into `CompressionStream("gzip")`. Memory stays bounded by the
 * chunk size plus the *compressed* output (kept as Blob parts); the raw trace is never materialised.
 */
async function pass2(
  file: Blob,
  handler: TraceHandler | null,
  _anonymize: unknown,
  opts: PrepareRuntimeOptions,
): Promise<Blob> {
  const src = await openTraceSource(file, { signal: opts.signal });
  const scanner = handler === null ? null : new JsonScanner(handler, true, TRACE_KNOWN_KEYS);
  const tick = makeProgress(opts.onProgress, scanner === null ? "compressing" : "rewriting", src);
  const gz = new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;
  const writer = gz.writable.getWriter();
  const parts: Uint8Array[] = [];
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

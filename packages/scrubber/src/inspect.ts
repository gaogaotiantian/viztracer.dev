import type { InspectResult } from "@vt/contracts";
import { isScrubSupportedVersion, WASM_WARN_COMPRESSED_BYTES, WASM_WARN_RAW_BYTES } from "@vt/contracts";
import { JsonScanner } from "./scanner";
import { makeProgress, openTraceSource, type ProgressFn } from "./source";
import { TRACE_KNOWN_KEYS, TraceHandler } from "./trace-handler";

export interface InspectOptions {
  /** Raw upload limit; local inspection defaults to the absolute v1.0 safety ceiling. */
  limit?: number | undefined;
  onProgress?: ProgressFn | undefined;
  signal?: AbortSignal | undefined;
}

/** Pass 1: stream the (decompressed) trace once, collecting stats and validating structure. Never builds a tree. */
export async function inspectTrace(file: Blob, opts: InspectOptions = {}): Promise<InspectResult> {
  const src = await openTraceSource(file, { signal: opts.signal, limit: opts.limit });
  const handler = new TraceHandler({ collect: true });
  const scanner = new JsonScanner(handler, false, TRACE_KNOWN_KEYS);
  const tick = makeProgress(opts.onProgress, "scanning", src);
  try {
    if (src.isGzipped) opts.onProgress?.("decompressing", 0);
    for (;;) {
      const chunk = await src.read();
      if (chunk === null) break;
      scanner.process(chunk);
      tick();
    }
    scanner.finish();
  } finally {
    await src.close();
  }
  const st = handler.finalStats();
  const files = st.modernFiles.count > 0 ? st.modernFiles : st.legacyFiles;
  const decompressedBytes = scanner.bytesIn;
  return {
    isGzipped: src.isGzipped,
    originalBytes: file.size,
    decompressedBytes,
    viztracerVersion: st.viztracerVersion,
    hasLegacyTopLevelKeys: st.hasLegacyTopLevelKeys,
    scrubSupported: isScrubSupportedVersion(st.viztracerVersion) && !st.hasLegacyTopLevelKeys,
    overflow: st.overflow,
    eventCount: st.eventCount,
    durationMs: st.maxEnd >= st.minTs ? (st.maxEnd - st.minTs) / 1000 : 0,
    processCount: st.processCount,
    threadCount: st.threadCount,
    hasSourceCode: st.modernFiles.count > 0 || st.legacyFiles.count > 0,
    sourceFileCount: files.count,
    sourceCodeBytes: files.bytes,
    detectedPathPrefix: st.detectedPathPrefix,
    sensitiveCounts: st.sensitiveCounts,
    wasmWarning:
      (src.isGzipped && file.size > WASM_WARN_COMPRESSED_BYTES) || decompressedBytes > WASM_WARN_RAW_BYTES,
  };
}

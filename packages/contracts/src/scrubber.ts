import type { ErrorCode } from "./errors";
import type { TraceSummaryMeta } from "./schemas";

// PLAN §15.1 — Worker RPC contract between apps/web and packages/scrubber.

export type PrepareOptions =
  | { scrub: false }
  | {
      scrub: true;
      stripSourceCode: boolean;
      /** Replace project, library, standard library and home folders in recorded file paths with short names. */
      anonymizePaths: boolean;
    };

export type ScrubberRequest =
  | { id: string; type: "INSPECT"; file: File; limit?: number }
  | { id: string; type: "PREPARE_UPLOAD"; file: File; options: PrepareOptions; limit?: number }
  | { id: string; type: "CANCEL"; idToCancel: string };

export type ScrubberResponse =
  | {
      id: string;
      type: "PROGRESS";
      phase: "decompressing" | "scanning" | "rewriting" | "compressing" | "hashing";
      percent: number;
    }
  | { id: string; type: "INSPECT_OK"; result: InspectResult }
  | { id: string; type: "PREPARE_OK"; result: PrepareResult }
  | { id: string; type: "ERROR"; code: ErrorCode; message: string };

export interface InspectResult {
  isGzipped: boolean;
  originalBytes: number;
  decompressedBytes: number;
  viztracerVersion: string | null; // metadata.viztracer_version
  hasLegacyTopLevelKeys: boolean; // true if top-level "file_info" or "viztracer_metadata" exists
  scrubSupported: boolean; // semver(viztracerVersion) >= 2.0.0 && !hasLegacyTopLevelKeys
  overflow: boolean; // metadata.viztracer_overflow
  eventCount: number;
  durationMs: number;
  processCount: number;
  threadCount: number;
  hasSourceCode: boolean; // metadata.viztracer_file_info.files OR legacy top-level file_info.files non-empty
  sourceFileCount: number;
  sourceCodeBytes: number;
  detectedPathPrefix: string | null;
  sensitiveCounts: { funcArgs: number; returnValue: number; print: number; logging: number; audit: number };
  wasmWarning: boolean;
}

export interface PrepareResult {
  gzippedBlob: Blob;
  compressedBytes: number;
  sha256Hex: string;
  hasSourceCode: boolean;
  isScrubbed: boolean;
  summary: TraceSummaryMeta;
}

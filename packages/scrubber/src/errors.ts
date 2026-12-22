import type { ErrorCode } from "@vt/contracts";

/** Error codes the scrubber can surface (subset of the frozen contracts `ErrorCode`). */
export type ScrubberErrorCode = Extract<
  ErrorCode,
  | "INVALID_GZIP"
  | "INVALID_TRACE_JSON"
  | "DECOMPRESSION_LIMIT_EXCEEDED"
  | "UNSUPPORTED_VERSION_FOR_SCRUB"
  | "VALIDATION_ERROR"
  | "INTERNAL_ERROR"
>;

export class ScrubberError extends Error {
  readonly code: ScrubberErrorCode;
  constructor(code: ScrubberErrorCode, message: string) {
    super(message);
    this.name = "ScrubberError";
    this.code = code;
  }
}

export function isAbortError(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { name?: unknown }).name === "AbortError";
}

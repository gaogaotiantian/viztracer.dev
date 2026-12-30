import { type ApiClient, ApiClientError, createApiClient, type ErrorCode } from "@vt/contracts";

/** Same-origin API client (cookies are sent automatically; the API enforces `Origin === APP_ORIGIN`). */
export const api: ApiClient = createApiClient({ baseUrl: "" });

const MESSAGES: Record<ErrorCode, string> = {
  UNAUTHORIZED: "Please sign in to continue.",
  FORBIDDEN: "You don't have permission to do that.",
  ACCOUNT_SUSPENDED: "Your account is suspended.",
  ACCOUNT_DELETING: "Your account is being deleted.",
  INVALID_ORIGIN: "The request was blocked because it came from an unexpected origin.",
  NOT_FOUND: "Not found — it may have expired, been deleted, or the link was revoked.",
  VALIDATION_ERROR: "Some input was invalid.",
  INVALID_GZIP: "The file is not a valid gzip archive.",
  INVALID_TRACE_JSON: "The file does not look like a trace (expected a JSON object with traceEvents).",
  DECOMPRESSION_LIMIT_EXCEEDED: "This trace is larger than the limit for uncompressed traces.",
  UNSUPPORTED_VERSION_FOR_SCRUB:
    "Scrubbing requires a trace from VizTracer 2.0.0 or newer. Upgrade VizTracer and re-record.",
  CHECKSUM_MISMATCH: "The upload was corrupted in transit. Please try again.",
  FILE_TOO_LARGE: "The compressed trace exceeds your upload size limit.",
  QUOTA_EXCEEDED: "You've reached your account's limit. Delete some traces and try again.",
  BLOCKED_HASH: "This content can't be uploaded.",
  TURNSTILE_FAILED: "Bot verification failed. Please retry the challenge.",
  RATE_LIMITED: "Too many requests. Please try again later.",
  GUARDRAIL_ACTIVE: "New uploads are temporarily paused. Viewing and deleting still work.",
  INTERNAL_ERROR: "Something went wrong. Please try again.",
};

export function messageForCode(code: ErrorCode): string {
  return MESSAGES[code];
}

/** Human-friendly message for any thrown value (API envelope, scrubber error, or generic Error). */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (err.code === "DECOMPRESSION_LIMIT_EXCEEDED" && err.message !== err.code) return err.message;
    if (err.code === "VALIDATION_ERROR" && err.message && err.message !== err.code) {
      return `${MESSAGES.VALIDATION_ERROR} (${err.message})`;
    }
    return MESSAGES[err.code];
  }
  // fetch() rejects with a TypeError when the request never got a response.
  if (err instanceof TypeError) return "Couldn't reach the server. Check your connection and try again.";
  if (err instanceof Error) return err.message;
  return String(err);
}

export function errorCodeOf(err: unknown): ErrorCode | null {
  return err instanceof ApiClientError ? err.code : null;
}

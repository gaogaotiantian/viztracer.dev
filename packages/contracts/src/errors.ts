import { z } from "zod";

export const ErrorCodeSchema = z.enum([
  "UNAUTHORIZED", // 401
  "FORBIDDEN", // 403
  "ACCOUNT_SUSPENDED", // 403 — user_profiles.status === 'suspended'
  "ACCOUNT_DELETING", // 409 — user_profiles.status === 'deleting'
  "INVALID_ORIGIN", // 403 — CSRF Origin header !== APP_ORIGIN
  "NOT_FOUND", // 404 — missing, expired, deleted, or quarantined
  "VALIDATION_ERROR", // 400
  "INVALID_GZIP", // 400 — corrupt gzip or missing 0x1f 0x8b
  "INVALID_TRACE_JSON", // 400 — opening JSON prefix missing "traceEvents"
  "DECOMPRESSION_LIMIT_EXCEEDED", // 413 — the raw size the gzip trailer declares exceeds the ceiling for every tier
  "UNSUPPORTED_VERSION_FOR_SCRUB", // 422 — scrubbing requested but version < 2.0.0 or legacy keys present
  "CHECKSUM_MISMATCH", // 400 — X-Trace-Sha256 != server R2 SHA-256
  "FILE_TOO_LARGE", // 413 — Content-Length > tier.maxCompressedBytes
  "QUOTA_EXCEEDED", // 403 — trace count or total storage quota reached
  "BLOCKED_HASH", // 451 — SHA-256 on moderation blocklist
  "TURNSTILE_FAILED", // 403 — anonymous Turnstile token invalid/missing
  "RATE_LIMITED", // 429 — rate limit or daily/hourly cap reached
  "GUARDRAIL_ACTIVE", // 503 — Upload Cost Guardrail tripped (reads/deletes stay live)
  "INTERNAL_ERROR", // 500
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
    requestId: z.string(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorSchema>;

/** HTTP status for each error code (PLAN §12.1). */
export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  ACCOUNT_SUSPENDED: 403,
  ACCOUNT_DELETING: 409,
  INVALID_ORIGIN: 403,
  NOT_FOUND: 404,
  VALIDATION_ERROR: 400,
  INVALID_GZIP: 400,
  INVALID_TRACE_JSON: 400,
  DECOMPRESSION_LIMIT_EXCEEDED: 413,
  UNSUPPORTED_VERSION_FOR_SCRUB: 422,
  CHECKSUM_MISMATCH: 400,
  FILE_TOO_LARGE: 413,
  QUOTA_EXCEEDED: 403,
  BLOCKED_HASH: 451,
  TURNSTILE_FAILED: 403,
  RATE_LIMITED: 429,
  GUARDRAIL_ACTIVE: 503,
  INTERNAL_ERROR: 500,
};

/**
 * Thrown by route handlers and middleware. The canonical error handler (S1.5 `requestId.ts`) converts it into the
 * `ApiErrorSchema` envelope (adding `requestId`) with `status` as the HTTP status.
 */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? code);
    this.name = "ApiError";
    this.code = code;
    this.status = ERROR_HTTP_STATUS[code];
    this.details = details;
  }
}

/** Build the wire envelope for an `ApiError` (or any code) — used by the error handler. */
export function toErrorBody(
  code: ErrorCode,
  message: string,
  requestId: string,
  details?: Record<string, unknown>,
): ApiErrorBody {
  return { error: { code, message, ...(details === undefined ? {} : { details }), requestId } };
}

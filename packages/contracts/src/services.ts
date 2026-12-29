import type { GuardrailMode, GuardrailUpdateRequest } from "./schemas";

// PLAN §12.3 observability + DI service interfaces.

export interface AnalyticsEvent {
  type:
    | "upload_completed"
    | "trace_viewed"
    | "trace_downloaded"
    | "upload_rejected"
    | "rate_limited"
    | "error_5xx";
  actorHash?: string; // salted hash for DAU/WAU/MAU (omitted on viewer events)
  traceId?: string;
  country?: string;
  detail?: string;
  bytes?: number;
  durationMs?: number;
}

export interface ObservabilitySink {
  track(event: AnalyticsEvent): void;
  log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void;
}

/** Verifies a Cloudflare Turnstile token. `remoteIp` is the raw client IP (never logged/stored) or null. */
export interface TurnstileVerifier {
  verify(token: string, remoteIp: string | null): Promise<boolean>;
}

export interface GuardrailStatus {
  mode: GuardrailMode;
  /** Effective state: force_on → true, force_off → false, auto → usage >= thresholds. */
  tripped: boolean;
  maxStorageGb: number;
  maxDailyUploads: number;
  /** Current global usage the decision was based on. */
  storageBytes: number;
  dailyUploads: number;
  /** Storage owned by paid (Pro) accounts; reported, never counted against the thresholds. */
  paidStorageBytes: number;
}

/**
 * Upload Cost Guardrail (PLAN §6 / D10). Implemented by M5 (`packages/observability`) on top of
 * `TraceRepo.getGlobalUsage` + `ModerationRepo.get/setSystemConfig('guardrail')`; consumed by the M2 uploads route
 * (`isUploadBlocked` → `503 GUARDRAIL_ACTIVE`) and M5 admin routes (`getStatus` / `update`).
 * Only uploads are ever blocked; reads, downloads and deletes stay online.
 */
export interface GuardrailService {
  /**
   * `paid`: the uploader is on a paid tier. The thresholds protect against unpaid usage, so a paid upload is blocked
   * only by `force_on` (PLAN §14.7).
   */
  isUploadBlocked(opts?: { paid?: boolean }): Promise<boolean>;
  getStatus(): Promise<GuardrailStatus>;
  /** Persist new mode/thresholds (does NOT write the audit log; the admin route does). Returns the new status. */
  update(input: GuardrailUpdateRequest): Promise<GuardrailStatus>;
}

export type TierId = "anonymous" | "free"; // Additive 'pro' | 'power' arrive in v1.1 (Appendix A)

export const MAX_DECOMPRESSED_BYTES_V1 = 512 * 1024 * 1024; // Absolute v1.0 safety ceiling; uploads use the lower tier raw limit
export const WASM_WARN_COMPRESSED_BYTES = 60 * 1024 * 1024;
export const WASM_WARN_RAW_BYTES = 500 * 1024 * 1024;
export const TICKET_TTL_SECONDS = 300; // 5-minute revocation SLA
export const PENDING_UPLOAD_TTL_MS = 15 * 60 * 1000; // 15-minute activation deadline; Cron reaps 5 minutes after it
/** Cron hard-deletes soft-deleted trace metadata this long after `r2_purged_at` (PLAN §13.2D step 4). */
export const DELETED_METADATA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** Safe page size for every Cron loop (PLAN §13.2D). */
export const CRON_BATCH_SIZE = 50;

// Personal Access Tokens for the VizTracer CLI (PLAN §14.5).
export const API_TOKEN_PREFIX = "vt_pat_";
export const MAX_API_TOKENS_PER_USER = 10;
export const API_TOKEN_MAX_EXPIRY_DAYS = 365;
export const API_TOKEN_DEFAULT_EXPIRY_DAYS = 90;
/** `last_used_at` is refreshed at most once per this interval, so token requests rarely write to D1. */
export const API_TOKEN_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

export interface TierLimits {
  /** Maximum raw (uncompressed) trace size, never above MAX_DECOMPRESSED_BYTES_V1. */
  readonly maxRawBytes: number;
  readonly maxCompressedBytes: number;
  readonly maxUploadsPerDay: number;
  readonly maxStoredTraces: number | null;
  readonly maxTotalBytes: number | null;
  readonly retentionDays: number;
  readonly defaultVisibility: "unlisted_link" | "private";
  readonly canSetPrivate: boolean;
  readonly canExtendExpiry: boolean;
}

export const TIER_LIMITS: Record<TierId, TierLimits> = {
  anonymous: {
    maxRawBytes: 50 * 1024 * 1024,
    maxCompressedBytes: 10 * 1024 * 1024, // 10 MiB
    maxUploadsPerDay: 3,
    maxStoredTraces: null,
    maxTotalBytes: null,
    retentionDays: 7,
    defaultVisibility: "unlisted_link",
    canSetPrivate: false,
    canExtendExpiry: false,
  },
  free: {
    maxRawBytes: 200 * 1024 * 1024,
    maxCompressedBytes: 25 * 1024 * 1024, // 25 MiB
    maxUploadsPerDay: 15,
    maxStoredTraces: 25,
    maxTotalBytes: 500 * 1024 * 1024, // 500 MiB
    retentionDays: 30,
    defaultVisibility: "private",
    canSetPrivate: true,
    canExtendExpiry: true,
  },
};

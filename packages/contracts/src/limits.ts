/** Tiers a registered account can hold. `user_profiles.tier` stores one of these names as plain text (PLAN §14.7). */
export const USER_TIERS = ["free", "pro"] as const;
export type UserTier = (typeof USER_TIERS)[number];
export type TierId = "anonymous" | UserTier;

/** A stored tier this build does not know (e.g. after a rollback) gets Free limits. */
export function normalizeUserTier(stored: string): UserTier {
  return (USER_TIERS as readonly string[]).includes(stored) ? (stored as UserTier) : "free";
}

export const MAX_DECOMPRESSED_BYTES_V1 = 512 * 1024 * 1024; // Absolute v1.0 safety ceiling; uploads use the lower tier raw limit
export const WASM_WARN_COMPRESSED_BYTES = 60 * 1024 * 1024;
export const WASM_WARN_RAW_BYTES = 500 * 1024 * 1024;
export const TICKET_TTL_SECONDS = 300; // 5-minute revocation SLA
export const PENDING_UPLOAD_TTL_MS = 15 * 60 * 1000; // 15-minute activation deadline; Cron reaps 5 minutes after it
/** Cron hard-deletes soft-deleted trace metadata this long after `r2_purged_at` (PLAN §13.2D step 4). */
export const DELETED_METADATA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** `traces.expires_at` of a trace that never expires (9999-12-31). APIs send `expiresAt: null` for it. */
export const NEVER_EXPIRES_AT = 253_402_300_799_000;
/** What a never-expiring trace gets when its owner stops being Pro (PLAN §14.7). */
export const DOWNGRADE_RETENTION_MS = 60 * DAY_MS;
/** A GitHub Sponsors entitlement ends when no sync has confirmed it for this long. */
export const SPONSORS_UNCONFIRMED_GRACE_MS = 72 * 60 * 60 * 1000;
/** Minimum qualifying monthly sponsorship, in cents. */
export const SPONSORS_MIN_MONTHLY_CENTS = 700;
/** "Check now" runs the sync at most this often, for everyone together. */
export const SPONSORS_REFRESH_MIN_INTERVAL_MS = 60 * 1000;
export const SPONSORS_URL = "https://github.com/sponsors/gaogaotiantian";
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
  /** `null` = never expires. */
  readonly retentionDays: number | null;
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
  pro: {
    // Per-file limits stay at Free's until the upload stream is reworked and benchmarked (PLAN §14.7).
    maxRawBytes: 200 * 1024 * 1024,
    maxCompressedBytes: 25 * 1024 * 1024, // 25 MiB
    maxUploadsPerDay: 100,
    maxStoredTraces: 500,
    maxTotalBytes: 50 * 1024 * 1024 * 1024, // 50 GiB
    retentionDays: null,
    defaultVisibility: "private",
    canSetPrivate: true,
    canExtendExpiry: false,
  },
};

/** Paid tiers: their usage is not counted against the Upload Cost Guardrail. */
export function isPaidTier(tier: TierId): boolean {
  return tier !== "anonymous" && tier !== "free";
}

/** `expires_at` for a trace stored now under `limits`. */
export function expiryFor(limits: TierLimits, now: number): number {
  return limits.retentionDays === null ? NEVER_EXPIRES_AT : now + limits.retentionDays * DAY_MS;
}

/** API form of `traces.expires_at`: `null` when the trace never expires. */
export function expiresAtForApi(expiresAt: number): number | null {
  return expiresAt >= NEVER_EXPIRES_AT ? null : expiresAt;
}

/** Tiers a registered account can hold. `user_profiles.tier` stores one of these names as plain text (PLAN §14.7). */
export const USER_TIERS = ["free", "pro"] as const;
export type UserTier = (typeof USER_TIERS)[number];
export type TierId = "anonymous" | UserTier;

/** A stored tier this build does not know (e.g. after a rollback) gets Free limits. */
export function normalizeUserTier(stored: string): UserTier {
  return (USER_TIERS as readonly string[]).includes(stored) ? (stored as UserTier) : "free";
}

export const MAX_DECOMPRESSED_BYTES_V1 = 512 * 1024 * 1024; // Raw-size safety ceiling for every upload, whatever the tier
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
/**
 * The hourly Cron runs the Sponsors sync only when its last good one is at least this old: once a day, half an hour
 * short of 24 so that Cron jitter never skips a day. The webhook is the normal path; this catches missed deliveries.
 */
export const SPONSORS_DAILY_SYNC_INTERVAL_MS = 23.5 * 60 * 60 * 1000;
/** Largest webhook delivery we read. Sponsorship events are a few KiB. */
export const SPONSORS_WEBHOOK_MAX_BYTES = 256 * 1024;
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

/** VizTracer traces compress about 10:1 (measured on its example traces). Only used to describe limits. */
export const TYPICAL_COMPRESSION_RATIO = 10;

/**
 * `maxTotalBytes` of every registered tier: a safety cap, not a quota users should know about.
 *
 * `maxStoredTraces` and `maxCompressedBytes` already bound an account's storage (about 24 GiB on Pro), so a third
 * limit only confused users. This cap sits well above that and only limits the cost if something goes wrong, such as
 * a broken trace count check or a mistyped limit. Never show it to users. It must stay at least
 * `maxStoredTraces * maxCompressedBytes` for every tier (tested), so raise it if a tier outgrows it.
 *
 * The enforcement (upload reservation, expiry extension, `QUOTA_EXCEEDED` with `limit: "storage"`) is also kept
 * because a real quota may return when the tiers are tuned. To bring it back for a tier, set its `maxTotalBytes` to
 * the quota and show the limit again in the web app's `QuotaMeter`.
 */
export const STORAGE_SAFETY_CAP_BYTES = 100 * 1024 ** 3; // 100 GiB

/**
 * How the numbers below are chosen:
 * - `maxCompressedBytes` is the per-tier size limit. Clients check it after compressing; the server enforces it.
 * - `maxRawBytes` is the same safety ceiling for every tier (what the viewer can open). The server only compares
 *   it with the size the gzip trailer declares; official clients measure it.
 * - `maxTotalBytes` is only a safety cap for now: see `STORAGE_SAFETY_CAP_BYTES`.
 */
export interface TierLimits {
  /** Maximum raw (uncompressed) trace size: MAX_DECOMPRESSED_BYTES_V1 for every tier. */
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
    maxRawBytes: MAX_DECOMPRESSED_BYTES_V1,
    maxCompressedBytes: 5 * 1024 * 1024, // 5 MiB
    maxUploadsPerDay: 3,
    maxStoredTraces: null,
    maxTotalBytes: null,
    retentionDays: 7,
    defaultVisibility: "unlisted_link",
    canSetPrivate: false,
    canExtendExpiry: false,
  },
  free: {
    maxRawBytes: MAX_DECOMPRESSED_BYTES_V1,
    maxCompressedBytes: 20 * 1024 * 1024, // 20 MiB
    maxUploadsPerDay: 15,
    maxStoredTraces: 25,
    maxTotalBytes: STORAGE_SAFETY_CAP_BYTES,
    retentionDays: 30,
    defaultVisibility: "private",
    canSetPrivate: true,
    canExtendExpiry: true,
  },
  pro: {
    maxRawBytes: MAX_DECOMPRESSED_BYTES_V1,
    maxCompressedBytes: 50 * 1024 * 1024, // 50 MiB
    maxUploadsPerDay: 100,
    maxStoredTraces: 500,
    maxTotalBytes: STORAGE_SAFETY_CAP_BYTES,
    retentionDays: null,
    defaultVisibility: "private",
    canSetPrivate: true,
    canExtendExpiry: false,
  },
};

/** About how large a trace's JSON is when it just fits `limits`: what users are shown as the trace size. */
export function approxRawBytes(limits: TierLimits): number {
  return Math.min(limits.maxCompressedBytes * TYPICAL_COMPRESSION_RATIO, limits.maxRawBytes);
}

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

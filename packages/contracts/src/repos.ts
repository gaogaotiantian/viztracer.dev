import { buildShareUrl } from "./http";
import { expiresAtForApi, type TierLimits, type UserTier } from "./limits";
import type {
  AbuseReportView,
  ApiTokenScope,
  ApiTokenView,
  EntitlementView,
  ListTracesQuery,
  PublicTraceMeta,
  ReportReason,
  ReportStatus,
  TraceItem,
  TraceState,
  TraceSummaryMeta,
  UsageView,
  UserProfile,
  UserStatus,
  Visibility,
} from "./schemas";

// ===============================================================================================================
// Repository interfaces (PLAN §12.3). Defined here so route modules depend only on `@vt/contracts`;
// `@vt/db` implements them (`createRepos(db)`). All timestamps are epoch milliseconds. Methods never throw for
// "expected" outcomes (not found / cap reached) — they return null / discriminated results. Authorization
// (owner vs. admin vs. delete token) is the caller's job unless a method takes `ownerId`.
// ===============================================================================================================

/** A `traces` row in camelCase with JSON columns decoded. Internal: never serialize directly to clients. */
export interface TraceRecord {
  id: string;
  ownerId: string | null;
  actorKey: string;
  r2Key: string;
  state: TraceState;
  title: string;
  description: string;
  tags: string[];
  visibility: Visibility;
  shareToken: string | null;
  anonDeleteHash: string | null;
  compressedBytes: number;
  /** Uncompressed size as the upload declared it (gzip trailer). Display only: never bill or limit by it. */
  rawBytes: number | null;
  sha256: string;
  hasSourceCode: boolean;
  isScrubbed: boolean;
  summary: TraceSummaryMeta;
  /** `NEVER_EXPIRES_AT` while the owner is Pro. */
  expiresAt: number;
  quarantinedAt: number | null;
  quarantineReason: string | null;
  deletedAt: number | null;
  r2PurgedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Mapper: record → `TraceItem` DTO (`shareUrl` is built from `appOrigin`; non-null only for `unlisted_link`). */
export function toTraceItem(rec: TraceRecord, appOrigin: string): TraceItem {
  return {
    id: rec.id,
    title: rec.title,
    description: rec.description,
    tags: rec.tags,
    visibility: rec.visibility,
    shareUrl:
      rec.shareToken && rec.visibility === "unlisted_link" ? buildShareUrl(appOrigin, rec.shareToken) : null,
    compressedBytes: rec.compressedBytes,
    hasSourceCode: rec.hasSourceCode,
    isScrubbed: rec.isScrubbed,
    summary: rec.summary,
    expiresAt: expiresAtForApi(rec.expiresAt),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

/** Mapper: record → `PublicTraceMeta` (no owner, tags, token or visibility). */
export function toPublicTraceMeta(rec: TraceRecord): PublicTraceMeta {
  return {
    id: rec.id,
    title: rec.title,
    description: rec.description,
    compressedBytes: rec.compressedBytes,
    hasSourceCode: rec.hasSourceCode,
    summary: rec.summary,
    expiresAt: expiresAtForApi(rec.expiresAt),
    createdAt: rec.createdAt,
    hasDeleteToken: rec.ownerId === null && rec.anonDeleteHash !== null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// TraceRepo
// ---------------------------------------------------------------------------------------------------------------

/** Fields common to both reservation branches. `compressedBytes` is the exact Content-Length (N), `sha256` is H. */
export interface ReserveBase {
  id: string; // tr_<ulid>
  r2Key: string; // 'anon/…' | 'traces/…'
  /** `u:<userId>` (registered) | `ip:<ipPrefixHash>` (anonymous) — keys the daily counter and pending accounting. */
  actorKey: string;
  title: string;
  description: string;
  tags: string[];
  visibility: Visibility;
  hasSourceCode: boolean;
  isScrubbed: boolean;
  summary: TraceSummaryMeta;
  compressedBytes: number;
  sha256: string;
  expiresAt: number;
  /** `utcDay(now)`; selects the `daily_upload_counters` row. */
  utcDay: string;
  now: number;
  limits: TierLimits;
}

export interface ReserveRegisteredInput extends ReserveBase {
  ownerId: string;
  /**
   * The tier `limits` and `expiresAt` were derived from. The reservation only succeeds while the profile still has
   * it; otherwise `TIER_CHANGED`, and the caller must redo its limit decisions with the fresh tier.
   */
  expectedTier: UserTier;
}

export interface ReserveAnonymousInput extends ReserveBase {
  /** SHA-256 hex of the one-time delete token (the token itself is returned to the client by the route). */
  anonDeleteHash: string;
}

export type ReserveFailureCode =
  | "ACCOUNT_SUSPENDED"
  | "ACCOUNT_DELETING"
  | "QUOTA_EXCEEDED"
  | "RATE_LIMITED"
  /** Internal, never sent to clients: the owner's tier is no longer `expectedTier`. */
  | "TIER_CHANGED";
export type ReserveResult =
  | { ok: true }
  | { ok: false; code: "QUOTA_EXCEEDED"; limit: "traces" | "storage"; used: number; max: number }
  | { ok: false; code: Exclude<ReserveFailureCode, "QUOTA_EXCEEDED"> };

export interface ActivatePendingInput {
  id: string;
  /** 128-bit token for `unlisted_link` traces (anonymous always), null for private. */
  shareToken: string | null;
  utcDay: string;
  now: number;
  /** Uncompressed size the upload declared, as the upload stream reports it. */
  rawBytes?: number | null;
}
export type ActivateResult = { ok: true; trace: TraceRecord } | { ok: false };

export type TraceSort = ListTracesQuery["sort"];

export interface ListByOwnerResult {
  items: TraceRecord[];
  nextCursor: string | null;
}

export interface UpdateOwnedInput {
  title?: string;
  description?: string;
  tags?: string[];
  visibility?: Visibility;
}

/** What a soft delete / expiry / takedown removed, so the caller can `R2.delete(r2Key)` and then `markPurgedBatch`. */
export interface DeletedTraceInfo {
  id: string;
  r2Key: string;
  ownerId: string | null;
  sha256: string;
  previousState: TraceState;
}

export interface PurgeCandidate {
  id: string;
  r2Key: string;
}

export type QuarantineResult =
  { ok: true; trace: TraceRecord; oldR2Key: string } | { ok: false; reason: "not_found" | "not_active" };

export type RestoreResult =
  | { ok: true; trace: TraceRecord; oldR2Key: string }
  | { ok: false; reason: "not_found" | "not_quarantined" | "no_owner" | "owner_unavailable" };

/** Usage that counts against the Upload Cost Guardrail: everything not owned by a paid (Pro) account (PLAN §14.7). */
export interface GlobalUsage {
  /** SUM(compressed_bytes) of unpaid traces whose R2 object may exist (pending + active + quarantined). */
  storageBytes: number;
  /** Unpaid uploads counted for `utcDay`: SUM(daily_upload_counters.count) + pending reservations. */
  dailyUploads: number;
  /** The same storage sum for traces owned by paid accounts (reported only). */
  paidStorageBytes: number;
}

export interface QuotaDriftEntry {
  userId: string;
  cachedBytes: number;
  actualBytes: number;
  cachedCount: number;
  actualCount: number;
}

export interface TraceRepo {
  /** Registered branch of the single-statement atomic reservation (PLAN §13.2A). Never touches R2. */
  reservePendingRegistered(input: ReserveRegisteredInput): Promise<ReserveResult>;
  /** Anonymous branch (no user_profiles lookup). Sets `owner_id = NULL`, `anon_delete_hash`. */
  reservePendingAnonymous(input: ReserveAnonymousInput): Promise<ReserveResult>;
  /**
   * CAS `pending → active` then batch(daily counter +1, owner quota +1/+bytes). `{ok:false}` when the row is no
   * longer pending (e.g. reaped) — the caller must `R2.delete(r2Key)` and return 500.
   */
  activatePendingTrace(input: ActivatePendingInput): Promise<ActivateResult>;
  /** `DELETE … WHERE id=? AND state='pending'`. Returns whether a row was removed. */
  failPendingTrace(id: string): Promise<boolean>;

  /** Any state. For admin / anonymous-delete / diagnostics. */
  findById(id: string): Promise<TraceRecord | null>;
  /** Owner's ACTIVE, non-expired trace, else null (missing/foreign/expired/deleted/quarantined all look alike). */
  findOwnedById(ownerId: string, id: string, now: number): Promise<TraceRecord | null>;
  /** ACTIVE, non-expired `unlisted_link` trace by share token whose owner is not suspended, else null. */
  findPublicByShareToken(shareToken: string, now: number): Promise<TraceRecord | null>;
  listByOwner(ownerId: string, query: ListTracesQuery, now: number): Promise<ListByOwnerResult>;
  /** Patch metadata; handles share-token mint/clear on visibility change. Null if not an active owned trace. */
  updateOwned(ownerId: string, id: string, patch: UpdateOwnedInput, now: number): Promise<TraceRecord | null>;
  /**
   * One conditional UPDATE: extends the expiry only while the owner is within quota, so an account over its limits
   * (e.g. after a downgrade) cannot keep everything alive by extending. Null if not an active owned trace.
   */
  extendExpiryOwned(
    ownerId: string,
    id: string,
    patch: UpdateOwnedInput,
    now: number,
  ): Promise<TraceRecord | "quota_exceeded" | null>;
  /** New 128-bit token for an active `unlisted_link` trace; null if not found / not unlisted. */
  rotateShareToken(ownerId: string, id: string, now: number): Promise<TraceRecord | null>;

  /**
   * Atomic batch(quota decrement if owned+active, state='deleted' + scrub). Accepts `active` (and `quarantined`
   * when `includeQuarantined`). Null when the trace is not in an accepted state. Caller then `R2.delete(r2Key)` and
   * `markPurgedBatch([id], now)`.
   */
  softDeleteTrace(input: {
    id: string;
    now: number;
    includeQuarantined?: boolean;
  }): Promise<DeletedTraceInfo | null>;
  /** Stamp `r2_purged_at` on deleted rows whose R2 object is gone (≤ 50 ids per call recommended). Returns count. */
  markPurgedBatch(ids: string[], now: number): Promise<number>;

  /**
   * `active → quarantined` (+ owner quota decrement). The R2 copy (`anon/` → `quarantine/`) is done by the caller
   * BEFORE this; pass the new key (same as the old key when the blob is not moved). Caller deletes `oldR2Key`
   * afterwards if it changed.
   */
  quarantineTrace(input: {
    id: string;
    newR2Key: string;
    reason: string;
    now: number;
  }): Promise<QuarantineResult>;
  /**
   * `quarantined → active` with `visibility='private'`, no share token, owner quota + back. The new expiry is
   * computed in SQL from the owner's tier at that moment (never expires for Pro, else Free retention).
   * Rejects ownerless traces (anonymous, or owner account deleted → `no_owner`) and owners not `active` (`owner_unavailable`).
   */
  restoreQuarantinedTrace(input: { id: string; newR2Key: string; now: number }): Promise<RestoreResult>;

  // ----- Cron (PLAN §13.2D); every list is LIMIT-bounded (default 50) -----
  /** Step 1a: pending rows older than PENDING_UPLOAD_TTL_MS plus a 5-minute reap grace. Caller R2.delete()s then calls reap. */
  listStalePendingBatch(now: number, limit?: number): Promise<PurgeCandidate[]>;
  /** Step 1b: `DELETE … WHERE id IN (…) AND state='pending'`. Returns rows removed. */
  reapStalePendingBatch(ids: string[]): Promise<number>;
  /** Step 2: soft-delete overdue active traces + decrement owner quotas in one batch. Returns what to R2.delete. */
  expireOverdueBatch(now: number, limit?: number): Promise<DeletedTraceInfo[]>;
  /**
   * Step 3: deleted rows whose R2 object is not yet purged, oldest first (keyset pagination via `after`, so a
   * permanently failing row cannot starve the rest of the queue).
   */
  listPendingPurgeBatch(
    limit?: number,
    after?: { deletedAt: number; id: string } | null,
  ): Promise<(PurgeCandidate & { deletedAt: number })[]>;
  /** Step 4: hard-delete deleted rows with `r2_purged_at < now - 30d`. Returns rows removed. */
  purgeOldDeletedMetadata(now: number, limit?: number): Promise<number>;
  /** Step 5a: prune `daily_upload_counters` older than 7 days and `hourly_report_counters` older than 48 hours. */
  pruneCounters(now: number): Promise<{ daily: number; hourly: number }>;
  /** Step 5b (report-only): users whose cached quota differs from the live sum of their ACTIVE traces. */
  findQuotaDrift(limit?: number): Promise<QuotaDriftEntry[]>;
  /** Step 5b (report-only): which of `r2Keys` are referenced by any trace row (any state). ≤ 90 keys per call. */
  findKnownR2Keys(r2Keys: string[]): Promise<Set<string>>;

  /** Inputs for the Upload Cost Guardrail evaluator. */
  getGlobalUsage(utcDay: string): Promise<GlobalUsage>;
}

// ---------------------------------------------------------------------------------------------------------------
// UserRepo
// ---------------------------------------------------------------------------------------------------------------

export interface UserProfileWithUsage {
  user: UserProfile;
  usage: UsageView;
}

/** Everything in `AdminOverviewResponse` the DB can answer. The route adds guardrail, maxBytes, analytics30d, lastReconcile. */
export interface AdminRollups {
  users: { total: number; new24h: number; new7d: number; new30d: number };
  traces: { active: number; pending: number; quarantined: number; pendingPurge: number };
  storage: { totalBytes: number; anonBytes: number; registeredBytes: number; proBytes: number };
  topUsers: { userId: string; email: string; usedBytes: number; traceCount: number; status: UserStatus }[];
}

export interface UserRepo {
  /** `INSERT OR IGNORE INTO user_profiles` for an existing `users` row (call on every authenticated request). */
  ensureProfile(userId: string, now: number): Promise<void>;
  /** Joins `users` + `user_profiles`; `isAdmin` is supplied by the caller (ADMIN_USER_IDS). Null if no such user. */
  getProfileWithUsage(
    userId: string,
    opts: { utcDay: string; isAdmin: boolean; now?: number },
  ): Promise<UserProfileWithUsage | null>;
  /** active ↔ suspended only; never changes a `deleting` account. Returns whether a row changed. */
  setStatus(userId: string, status: Exclude<UserStatus, "deleting">, now: number): Promise<boolean>;
  /** `DELETE FROM sessions WHERE user_id = ?` (used when suspending). Returns rows removed. */
  revokeSessions(userId: string): Promise<number>;
  /**
   * §13.2C steps 1–3 (idempotent): set status='deleting', then in one batch soft-delete + orphan (owner_id=NULL) every
   * non-quarantined trace and orphan quarantined ones. Returns the R2 objects still to delete, or null if the user/
   * profile does not exist. Caller: `R2.delete(keys)` → `traces.markPurgedBatch(ids)` → `finalizeAccountDeletion`.
   */
  beginAccountDeletion(userId: string, now: number): Promise<{ toPurge: PurgeCandidate[] } | null>;
  // (`beginAccountDeletion` also deletes the user's `api_tokens` in the same batch.)
  /** §13.2C step 5: delete the actor's daily counters and the `users` row (cascades sessions/accounts/profile). */
  finalizeAccountDeletion(userId: string): Promise<boolean>;
  getAdminOverviewRollups(now: number): Promise<AdminRollups>;
}

// ---------------------------------------------------------------------------------------------------------------
// ApiTokenRepo — Personal Access Tokens (PLAN §14.5). The secret itself is never stored, only its SHA-256.
// ---------------------------------------------------------------------------------------------------------------

/** An `api_tokens` row without its hash. `scopes` is the normalised stored form (write implies read). */
export interface ApiTokenRecord {
  id: string;
  userId: string;
  name: string;
  tokenHint: string;
  scopes: ApiTokenScope[];
  expiresAt: number;
  lastUsedAt: number | null;
  createdAt: number;
}

export function toApiTokenView(rec: ApiTokenRecord): ApiTokenView {
  return {
    id: rec.id,
    name: rec.name,
    tokenHint: rec.tokenHint,
    scopes: rec.scopes,
    expiresAt: rec.expiresAt,
    lastUsedAt: rec.lastUsedAt,
    createdAt: rec.createdAt,
  };
}

export interface CreateApiTokenInput {
  id: string;
  userId: string;
  name: string;
  /** Lowercase hex SHA-256 of the full secret. */
  tokenHash: string;
  tokenHint: string;
  scopes: ApiTokenScope[];
  expiresAt: number;
  now: number;
  maxTokens: number;
}

export type CreateApiTokenResult =
  | { ok: true; token: ApiTokenRecord }
  | { ok: false; code: "ACCOUNT_SUSPENDED" | "ACCOUNT_DELETING" }
  | { ok: false; code: "QUOTA_EXCEEDED"; used: number; max: number };

export interface ApiTokenRepo {
  /**
   * One conditional INSERT: succeeds only while the owner's profile is `active` AND they hold fewer than `maxTokens`
   * tokens (expired ones count), so it cannot race the cap, suspension or account deletion.
   */
  createIfUnderCap(input: CreateApiTokenInput): Promise<CreateApiTokenResult>;
  /** Newest first, including expired tokens. */
  listByUser(userId: string): Promise<ApiTokenRecord[]>;
  /** Revoke = delete. False if the token does not exist or belongs to someone else. */
  deleteOwned(userId: string, id: string): Promise<boolean>;
  /** Lookup by hash; null if unknown or `expires_at <= now`. */
  findActiveByHash(tokenHash: string, now: number): Promise<ApiTokenRecord | null>;
  /** Conditional UPDATE: only writes if `last_used_at` is null or at least `minIntervalMs` old. */
  touchLastUsed(id: string, now: number, minIntervalMs: number): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// DeviceCodeRepo — CLI browser login (PLAN §14.6). Better Auth's plugin owns the rows; this covers the two writes it
// does not do safely or at all.
// ---------------------------------------------------------------------------------------------------------------

export interface DeviceCodeRepo {
  /**
   * Records the owner's decision with ONE conditional UPDATE: only a `pending`, unexpired code owned by `userId`
   * changes, so approve and deny cannot both win and a decision is final. Null if nothing changed, else the code's
   * stored `scope`.
   */
  decide(input: {
    userCode: string;
    userId: string;
    decision: "approved" | "denied";
    now: number;
  }): Promise<{ scope: string | null } | null>;
  /** Deletes abandoned codes; returns how many. */
  deleteExpired(now: number): Promise<number>;
}

// ---------------------------------------------------------------------------------------------------------------
// EntitlementRepo — what grants a tier (PLAN §14.7). `user_profiles.tier` is a cache derived from these rows.
// Every method that changes a row recomputes the affected tiers and trace expiries in the SAME D1 batch.
// ---------------------------------------------------------------------------------------------------------------

/** An `entitlements` row. Name columns are plain strings: a newer build may have written values this one ignores. */
export interface EntitlementRecord {
  id: string;
  userId: string;
  source: string;
  tier: string;
  externalId: string | null;
  status: string;
  currentPeriodEnd: number | null;
  lastVerifiedAt: number;
  createdAt: number;
  updatedAt: number;
}

export function toEntitlementView(rec: EntitlementRecord): EntitlementView {
  return {
    id: rec.id,
    source: rec.source,
    tier: rec.tier,
    status: rec.status,
    currentPeriodEnd: rec.currentPeriodEnd,
    lastVerifiedAt: rec.lastVerifiedAt,
    createdAt: rec.createdAt,
  };
}

/** One qualifying GitHub sponsorship seen by a sync. Both ids come from GitHub. */
export interface ConfirmedSponsorship {
  /** Numeric GitHub user ID, as stored in `accounts.account_id`. */
  githubUserId: string;
  /** Sponsorship node ID (`entitlements.external_id`). */
  sponsorshipId: string;
}

export interface EntitlementRepairResult {
  /** Manual grants past their end and Sponsors grants unconfirmed for too long. */
  ended: number;
  /** Profiles whose cached tier was wrong. */
  tierChanges: number;
  /** Traces whose expiry was corrected (un-expired for Pro, 60 days after a downgrade). */
  tracesAdjusted: number;
}

export interface EntitlementRepo {
  /**
   * Confirm sponsorships: for each one whose GitHub account is linked to a user, upsert the `github_sponsors` row
   * (owner resolved from `accounts` inside the statement, `last_verified_at` only moves forward). Never ends a row;
   * revocation is by age, in {@link repair}. Returns how many matched a user.
   *
   * `observedAt` is when the sync started reading GitHub (default: the write time) and becomes `last_verified_at`. An
   * ended row is reactivated only by an observation newer than the one that ended it.
   */
  confirmSponsorships(
    sponsorships: ConfirmedSponsorship[],
    clock: () => number,
    observedAt?: number,
  ): Promise<number>;
  /**
   * End one sponsorship that a signed webhook event and a complete GitHub read started at `observedAt` both say is
   * over. A row confirmed by a read that started at or after `observedAt` is left alone; an
   * already-ended row only gets the newer stamp. True if the sponsorship has a row and it is now ended by this call.
   */
  endSponsorship(input: { sponsorshipId: string; observedAt: number; now: number }): Promise<boolean>;
  /** Admin grant, with its audit row. Null if the user has no profile. */
  grantManual(input: {
    userId: string;
    tier: UserTier;
    expiresAt: number | null;
    adminId: string;
    reason: string;
    now: number;
  }): Promise<EntitlementRecord | null>;
  /** End an active `manual` grant, with its audit row. Null if there is no such active manual grant. */
  revokeManual(input: {
    id: string;
    adminId: string;
    reason: string;
    now: number;
  }): Promise<EntitlementRecord | null>;
  /** Newest first. */
  listByUser(userId: string): Promise<EntitlementRecord[]>;
  /** The cached tier (normalised), or null if the user has no profile. */
  getTier(userId: string): Promise<UserTier | null>;
  /**
   * Hourly repair, independent of GitHub: end overdue grants, fix every cached tier that disagrees with its effective
   * entitlements, and fix trace expiries. Idempotent.
   */
  repair(now: number): Promise<EntitlementRepairResult>;
  countActive(source: string): Promise<number>;
  /**
   * Atomic throttle for the Sponsors sync: true (and the stamp moves to `now`) only if the last acquisition was at
   * least `minIntervalMs` ago.
   */
  tryAcquireSync(now: number, minIntervalMs: number): Promise<boolean>;
}

// ---------------------------------------------------------------------------------------------------------------
// ModerationRepo
// ---------------------------------------------------------------------------------------------------------------

export type AuditAction =
  | "quarantine"
  | "restore"
  | "takedown"
  | "dismiss_report"
  | "suspend_user"
  | "unsuspend_user"
  | "guardrail_update"
  | "grant_entitlement"
  | "revoke_entitlement";

export interface AuditLogEntry {
  id: string;
  adminId: string;
  action: AuditAction;
  targetId: string;
  reason: string;
  createdAt: number;
}

export interface CreateReportInput {
  traceId: string;
  reporterIpHash: string;
  reason: ReportReason;
  details: string;
  /** `utcHour(now)` */
  utcHour: string;
  maxPerHour: number;
  now: number;
}
export type CreateReportResult = { ok: true; reportId: string } | { ok: false };

export interface SystemConfigEntry {
  value: unknown;
  updatedAt: number;
}

/** Well-known `system_config` keys. */
export const SYSTEM_CONFIG_KEYS = {
  guardrail: "guardrail",
  lastReconcile: "last_reconcile",
  /** Throttle stamp of the GitHub Sponsors sync (PLAN §14.7). */
  sponsorsSync: "sponsors_sync",
  /** Stamp of the last daily Sponsors sync that passed every check (PLAN §14.7). */
  sponsorsDailySync: "sponsors_daily_sync",
} as const;

export interface ModerationRepo {
  isHashBlocked(sha256: string): Promise<boolean>;
  /** Idempotent (`INSERT OR IGNORE`). */
  blockHash(input: {
    sha256: string;
    reason: string;
    reportedTraceId: string | null;
    blockedBy: string;
    now: number;
  }): Promise<void>;
  /**
   * Atomic hourly cap: a single `INSERT … ON CONFLICT DO UPDATE … WHERE count < max RETURNING` gates the insert of
   * the `abuse_reports` row. `{ok:false}` ⇒ cap reached (→ `RATE_LIMITED`); nothing inserted.
   */
  createReportIfUnderHourlyCap(input: CreateReportInput): Promise<CreateReportResult>;
  listReports(opts: { status?: ReportStatus; limit: number }): Promise<AbuseReportView[]>;
  /** Resolve one report if it is still `open`. Returns whether it changed. */
  resolveReport(input: {
    id: string;
    status: Exclude<ReportStatus, "open">;
    resolvedBy: string;
    now: number;
  }): Promise<boolean>;
  /** Resolve a trace's `open` and `quarantined` reports (quarantine / restore / takedown) to `status`. Returns count. */
  resolveReportsForTrace(input: {
    traceId: string;
    status: Exclude<ReportStatus, "open">;
    resolvedBy: string;
    now: number;
  }): Promise<number>;
  appendAuditLog(input: {
    adminId: string;
    action: AuditAction;
    targetId: string;
    reason: string;
    now: number;
  }): Promise<AuditLogEntry>;
  listAuditLog(limit: number): Promise<AuditLogEntry[]>;
  getSystemConfig(key: string): Promise<SystemConfigEntry | null>;
  setSystemConfig(key: string, value: unknown, now: number): Promise<void>;
}

import { buildShareUrl } from "./http";
import type { TierLimits } from "./limits";
import type {
  AbuseReportView,
  ApiTokenScope,
  ApiTokenView,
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
  sha256: string;
  hasSourceCode: boolean;
  isScrubbed: boolean;
  summary: TraceSummaryMeta;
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
    expiresAt: rec.expiresAt,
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
    expiresAt: rec.expiresAt,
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
}

export interface ReserveAnonymousInput extends ReserveBase {
  /** SHA-256 hex of the one-time delete token (the token itself is returned to the client by the route). */
  anonDeleteHash: string;
}

export type ReserveFailureCode = "ACCOUNT_SUSPENDED" | "ACCOUNT_DELETING" | "QUOTA_EXCEEDED" | "RATE_LIMITED";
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
  /** New expiry candidate (`now + retention`); applied as `MAX(expires_at, value)` — never shortens. */
  extendExpiryTo?: number;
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

export interface GlobalUsage {
  /** SUM(compressed_bytes) of traces whose R2 object may exist (pending + active + quarantined). */
  storageBytes: number;
  /** Uploads counted for `utcDay`: SUM(daily_upload_counters.count) + pending reservations. */
  dailyUploads: number;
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
   * `quarantined → active` with `visibility='private'`, no share token, fresh `expiresAt`, owner quota + back.
   * Rejects ownerless traces (anonymous, or owner account deleted → `no_owner`) and owners not `active` (`owner_unavailable`).
   */
  restoreQuarantinedTrace(input: {
    id: string;
    newR2Key: string;
    now: number;
    expiresAt: number;
  }): Promise<RestoreResult>;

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
  storage: { totalBytes: number; anonBytes: number; registeredBytes: number };
  topUsers: { userId: string; email: string; usedBytes: number; traceCount: number; status: UserStatus }[];
}

export interface UserRepo {
  /** `INSERT OR IGNORE INTO user_profiles` for an existing `users` row (call on every authenticated request). */
  ensureProfile(userId: string, now: number): Promise<void>;
  /** Joins `users` + `user_profiles`; `isAdmin` is supplied by the caller (ADMIN_USER_IDS). Null if no such user. */
  getProfileWithUsage(
    userId: string,
    opts: { utcDay: string; isAdmin: boolean },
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
// ModerationRepo
// ---------------------------------------------------------------------------------------------------------------

export type AuditAction =
  | "quarantine"
  | "restore"
  | "takedown"
  | "dismiss_report"
  | "suspend_user"
  | "unsuspend_user"
  | "guardrail_update";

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
export const SYSTEM_CONFIG_KEYS = { guardrail: "guardrail", lastReconcile: "last_reconcile" } as const;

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

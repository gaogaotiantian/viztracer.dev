import {
  DAY_MS,
  type IdPrefix,
  NEVER_EXPIRES_AT,
  TIER_LIMITS,
  type TraceRecord,
  type TraceState,
  TraceStateSchema,
  type TraceSummaryMeta,
  USER_TIERS,
  type Visibility,
  VisibilitySchema,
} from "@vt/contracts";

export interface RepoOptions {
  /** Share/delete token generator (default: 128-bit random base64url). Inject for deterministic tests. */
  randomToken?: () => string;
  /** Id generator for reports / audit / entitlement rows (default: `newId` from contracts). */
  newId?: (prefix: Extract<IdPrefix, "rep" | "aud" | "ent">, now?: number) => string;
}

// ---- Tier names as SQL. The values are compile-time constants from `@vt/contracts`, never user input. ----
const sqlList = (names: readonly string[]): string => names.map((n) => `'${n}'`).join(", ");

/** Every tier this build knows. */
export const KNOWN_TIERS_SQL = sqlList(USER_TIERS);
/** Tiers whose traces never expire / expire after a retention period. */
export const NEVER_EXPIRING_TIERS_SQL = sqlList(
  USER_TIERS.filter((t) => TIER_LIMITS[t].retentionDays === null),
);
export const FINITE_TIERS_SQL = sqlList(USER_TIERS.filter((t) => TIER_LIMITS[t].retentionDays !== null));
/** Tiers that are paid for: their usage does not count against the Upload Cost Guardrail. */
export const PAID_TIERS_SQL = sqlList(USER_TIERS.filter((t) => t !== "free"));

/** A stored tier with unknown names read as 'free' (the SQL twin of `normalizeUserTier`). */
export const normalizedTierSql = (tierExpr: string): string =>
  `CASE WHEN ${tierExpr} IN (${KNOWN_TIERS_SQL}) THEN ${tierExpr} ELSE 'free' END`;

/** `expires_at` for a trace stored at `nowParam` by an owner whose stored tier is `tierExpr`. */
export function expiryForTierSql(tierExpr: string, nowParam: string): string {
  const arms = USER_TIERS.map((t) => {
    const days = TIER_LIMITS[t].retentionDays;
    return `WHEN '${t}' THEN ${days === null ? NEVER_EXPIRES_AT : `${nowParam} + ${days * DAY_MS}`}`;
  });
  return `CASE ${normalizedTierSql(tierExpr)} ${arms.join(" ")} END`;
}

/** A numeric tier limit as SQL for an owner whose stored tier is `tierExpr`; `null` (no limit) becomes `unlimited`. */
export function tierLimitSql(
  tierExpr: string,
  key: "maxStoredTraces" | "maxTotalBytes",
  unlimited: number,
): string {
  const arms = USER_TIERS.map((t) => `WHEN '${t}' THEN ${TIER_LIMITS[t][key] ?? unlimited}`);
  return `CASE ${normalizedTierSql(tierExpr)} ${arms.join(" ")} END`;
}

export interface TraceRow {
  id: string;
  owner_id: string | null;
  actor_key: string;
  r2_key: string;
  state: string;
  title: string;
  description: string;
  tags_json: string;
  visibility: string;
  share_token: string | null;
  anon_delete_hash: string | null;
  compressed_bytes: number;
  raw_bytes: number | null;
  sha256: string;
  has_source_code: number;
  is_scrubbed: number;
  summary_json: string;
  expires_at: number;
  quarantined_at: number | null;
  quarantine_reason: string | null;
  deleted_at: number | null;
  r2_purged_at: number | null;
  created_at: number;
  updated_at: number;
}

function parseJson<T>(s: string, fallback: T): T {
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

/**
 * The schema has no CHECK on name columns, so rows are validated here. A state or visibility this build does not know
 * fails closed: the row cannot be mapped, so the trace is never served.
 */
function parseName<T extends string>(
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
  column: string,
  value: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`traces.${column} holds a value this build does not know`);
  return parsed.data;
}

export function rowToTrace(r: TraceRow): TraceRecord {
  const tags = parseJson<unknown>(r.tags_json, []);
  const state: TraceState = parseName(TraceStateSchema, "state", r.state);
  const visibility: Visibility = parseName(VisibilitySchema, "visibility", r.visibility);
  return {
    id: r.id,
    ownerId: r.owner_id,
    actorKey: r.actor_key,
    r2Key: r.r2_key,
    state,
    title: r.title,
    description: r.description,
    tags: Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [],
    visibility,
    shareToken: r.share_token,
    anonDeleteHash: r.anon_delete_hash,
    compressedBytes: r.compressed_bytes,
    rawBytes: r.raw_bytes,
    sha256: r.sha256,
    hasSourceCode: r.has_source_code !== 0,
    isScrubbed: r.is_scrubbed !== 0,
    summary: parseJson<TraceSummaryMeta>(r.summary_json, {}),
    expiresAt: r.expires_at,
    quarantinedAt: r.quarantined_at,
    quarantineReason: r.quarantine_reason,
    deletedAt: r.deleted_at,
    r2PurgedAt: r.r2_purged_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** SQLite default bound-parameter ceiling in D1 is 100 per statement. */
export const MAX_IN_PARAMS = 50;

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function placeholders(n: number, start = 1): string {
  return Array.from({ length: n }, (_, i) => `?${start + i}`).join(",");
}

/** Standard soft-delete column assignments (scrubs user-provided metadata). */
export const SCRUB_SET =
  "title = '[deleted]', description = '', tags_json = '[]', summary_json = '{}', share_token = NULL";

import type { TraceRecord, TraceState, TraceSummaryMeta, Visibility } from "@vt/contracts";

export interface RepoOptions {
  /** Share/delete token generator (default: 128-bit random base64url). Inject for deterministic tests. */
  randomToken?: () => string;
  /** Id generator for reports / audit rows (default: `newId` from contracts). */
  newId?: (prefix: "rep" | "aud") => string;
}

export interface TraceRow {
  id: string;
  owner_id: string | null;
  actor_key: string;
  r2_key: string;
  state: TraceState;
  title: string;
  description: string;
  tags_json: string;
  visibility: Visibility;
  share_token: string | null;
  anon_delete_hash: string | null;
  compressed_bytes: number;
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

export function rowToTrace(r: TraceRow): TraceRecord {
  const tags = parseJson<unknown>(r.tags_json, []);
  return {
    id: r.id,
    ownerId: r.owner_id,
    actorKey: r.actor_key,
    r2Key: r.r2_key,
    state: r.state,
    title: r.title,
    description: r.description,
    tags: Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [],
    visibility: r.visibility,
    shareToken: r.share_token,
    anonDeleteHash: r.anon_delete_hash,
    compressedBytes: r.compressed_bytes,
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

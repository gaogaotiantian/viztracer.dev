import {
  type ActivatePendingInput,
  type ActivateResult,
  ApiError,
  base64UrlDecode,
  base64UrlEncode,
  CRON_BATCH_SIZE,
  DAY_MS,
  DELETED_METADATA_RETENTION_MS,
  type DeletedTraceInfo,
  randomToken as defaultRandomToken,
  type GlobalUsage,
  type ListByOwnerResult,
  type ListTracesQuery,
  normalizeUserTier,
  PENDING_UPLOAD_TTL_MS,
  type PurgeCandidate,
  type QuarantineResult,
  type QuotaDriftEntry,
  type ReserveAnonymousInput,
  type ReserveBase,
  type ReserveRegisteredInput,
  type ReserveResult,
  type RestoreResult,
  type TraceRecord,
  type TraceRepo,
  type UpdateOwnedInput,
  utcDay,
  utcHour,
  utf8Encode,
  VisibilitySchema,
} from "@vt/contracts";
import {
  chunk,
  expiryForTierSql,
  FINITE_TIERS_SQL,
  MAX_IN_PARAMS,
  normalizedTierSql,
  PAID_TIERS_SQL,
  placeholders,
  type RepoOptions,
  rowToTrace,
  SCRUB_SET,
  type TraceRow,
  tierLimitSql,
} from "./shared";

const UNLIMITED = Number.MAX_SAFE_INTEGER;
// Absorb clock skew and D1 latency between activation and stale-reap predicates.
const PENDING_REAP_GRACE_MS = 5 * 60 * 1000;

const INSERT_COLS = `id, owner_id, actor_key, r2_key, state, title, description, tags_json, visibility, share_token,
  anon_delete_hash, compressed_bytes, sha256, has_source_code, is_scrubbed, summary_json, expires_at, created_at, updated_at`;

// Shared tail of both reservation branches: the daily-cap predicate (counter row + this actor's pending rows).
const DAILY_CAP_PREDICATE = `COALESCE((SELECT count FROM daily_upload_counters WHERE actor_key = ?3 AND utc_day = ?16), 0)
    + COALESCE((SELECT COUNT(*) FROM traces WHERE actor_key = ?3 AND state = 'pending'), 0) < ?17`;

/**
 * Quota decrement for one trace that is about to leave 'active' (soft delete / expiry / quarantine). Runs BEFORE the
 * state-changing UPDATE inside the same batch so the subqueries still see state='active'. `extra` repeats any
 * additional guard of the following UPDATE so both statements agree.
 */
function decrementQuotaSql(extra = ""): string {
  return `UPDATE user_profiles SET
      quota_used_bytes = MAX(0, quota_used_bytes - COALESCE((SELECT compressed_bytes FROM traces WHERE id = ?1 AND state = 'active'${extra}), 0)),
      quota_trace_count = MAX(0, quota_trace_count - 1),
      updated_at = ?2
    WHERE user_id = (SELECT owner_id FROM traces WHERE id = ?1 AND state = 'active'${extra})`;
}

export function createTraceRepo(db: D1Database, opts: RepoOptions = {}): TraceRepo {
  const mintToken = opts.randomToken ?? (() => defaultRandomToken(16));

  const q = (sql: string, ...params: unknown[]) => db.prepare(sql).bind(...params);

  async function findById(id: string): Promise<TraceRecord | null> {
    const r = await q("SELECT * FROM traces WHERE id = ?1", id).first<TraceRow>();
    return r ? rowToTrace(r) : null;
  }

  function reserveParams(
    b: ReserveBase,
    ownerId: string | null,
    anonHash: string | null,
    maxBytes: number,
    maxCount: number,
  ) {
    return [
      b.id, //                  ?1
      ownerId, //               ?2
      b.actorKey, //            ?3
      b.r2Key, //               ?4
      b.title, //               ?5
      b.description, //         ?6
      JSON.stringify(b.tags), //?7
      b.visibility, //          ?8
      b.compressedBytes, //     ?9
      b.sha256, //              ?10
      b.hasSourceCode ? 1 : 0, //?11
      b.isScrubbed ? 1 : 0, //  ?12
      JSON.stringify(b.summary), //?13
      b.expiresAt, //           ?14
      b.now, //                 ?15
      b.utcDay, //              ?16
      b.limits.maxUploadsPerDay, //?17
      maxBytes, //              ?18
      maxCount, //              ?19
      anonHash, //              ?20
    ];
  }

  async function reservePendingRegistered(input: ReserveRegisteredInput): Promise<ReserveResult> {
    const maxBytes = input.limits.maxTotalBytes ?? UNLIMITED;
    const maxCount = input.limits.maxStoredTraces ?? UNLIMITED;
    // PLAN §13.2A registered branch: ONE conditional INSERT … SELECT; 0 rows inserted if any predicate fails.
    const res = await q(
      `INSERT INTO traces (${INSERT_COLS})
       SELECT ?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, ?8, NULL, ?20, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15
       WHERE EXISTS (SELECT 1 FROM user_profiles WHERE user_id = ?2 AND status = 'active'
                       AND ${normalizedTierSql("tier")} = ?21)
         AND COALESCE((SELECT SUM(compressed_bytes) FROM traces WHERE owner_id = ?2 AND state IN ('pending','active')), 0) + ?9 <= ?18
         AND COALESCE((SELECT COUNT(*) FROM traces WHERE owner_id = ?2 AND state IN ('pending','active')), 0) + 1 <= ?19
         AND ${DAILY_CAP_PREDICATE}`,
      ...reserveParams(input, input.ownerId, null, maxBytes, maxCount),
      input.expectedTier, // ?21: the limits and expiry above were derived from this tier
    ).run();
    if (res.meta.changes === 1) return { ok: true };
    return diagnoseRegistered(input, maxBytes, maxCount);
  }

  async function diagnoseRegistered(
    input: ReserveRegisteredInput,
    maxBytes: number,
    maxCount: number,
  ): Promise<Extract<ReserveResult, { ok: false }>> {
    const profile = await q(
      "SELECT status, tier FROM user_profiles WHERE user_id = ?1",
      input.ownerId,
    ).first<{
      status: string;
      tier: string;
    }>();
    // A missing profile means the user row is gone / being removed.
    if (!profile || profile.status === "deleting") return { ok: false, code: "ACCOUNT_DELETING" };
    // Anything but 'active' (including a status this build does not know) is read-only.
    if (profile.status !== "active") return { ok: false, code: "ACCOUNT_SUSPENDED" };
    if (normalizeUserTier(profile.tier) !== input.expectedTier) return { ok: false, code: "TIER_CHANGED" };
    const usage = await q(
      "SELECT COALESCE(SUM(compressed_bytes), 0) AS bytes, COUNT(*) AS n FROM traces WHERE owner_id = ?1 AND state IN ('pending','active')",
      input.ownerId,
    ).first<{ bytes: number; n: number }>();
    if (usage && usage.n + 1 > maxCount)
      return { ok: false, code: "QUOTA_EXCEEDED", limit: "traces", used: usage.n, max: maxCount };
    if (usage && usage.bytes + input.compressedBytes > maxBytes)
      return { ok: false, code: "QUOTA_EXCEEDED", limit: "storage", used: usage.bytes, max: maxBytes };
    return { ok: false, code: "RATE_LIMITED" };
  }

  async function reservePendingAnonymous(input: ReserveAnonymousInput): Promise<ReserveResult> {
    // PLAN §13.2A anonymous branch: no user_profiles lookup.
    const res = await q(
      `INSERT INTO traces (${INSERT_COLS})
       SELECT ?1, NULL, ?3, ?4, 'pending', ?5, ?6, ?7, ?8, NULL, ?20, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15
       WHERE ${DAILY_CAP_PREDICATE}`,
      ...reserveParams(input, null, input.anonDeleteHash, UNLIMITED, UNLIMITED),
    ).run();
    return res.meta.changes === 1 ? { ok: true } : { ok: false, code: "RATE_LIMITED" };
  }

  async function activatePendingTrace(input: ActivatePendingInput): Promise<ActivateResult> {
    // One transaction: CAS pending→active, then (only if the CAS matched, via changes()) bump the daily counter and
    // the owner's cached quota. No window where the upload is counted neither as pending nor in the counter.
    const [cas] = await db.batch<TraceRow>([
      q(
        "UPDATE traces SET state = 'active', share_token = ?2, updated_at = ?3, raw_bytes = ?5 WHERE id = ?1 AND state = 'pending' AND created_at > ?4 RETURNING *",
        input.id,
        input.shareToken,
        input.now,
        input.now - PENDING_UPLOAD_TTL_MS,
        input.rawBytes ?? null,
      ),
      q(
        `INSERT INTO daily_upload_counters (actor_key, utc_day, count)
         SELECT actor_key, ?2, 1 FROM traces WHERE id = ?1 AND changes() > 0
         ON CONFLICT (actor_key, utc_day) DO UPDATE SET count = count + 1`,
        input.id,
        input.utcDay,
      ),
      q(
        `UPDATE user_profiles SET
           quota_used_bytes = quota_used_bytes + (SELECT compressed_bytes FROM traces WHERE id = ?1),
           quota_trace_count = quota_trace_count + 1,
           updated_at = ?2
         WHERE user_id = (SELECT owner_id FROM traces WHERE id = ?1) AND changes() > 0`,
        input.id,
        input.now,
      ),
    ]);
    const row = cas?.results[0];
    return row ? { ok: true, trace: rowToTrace(row) } : { ok: false };
  }

  async function failPendingTrace(id: string): Promise<boolean> {
    const res = await q("DELETE FROM traces WHERE id = ?1 AND state = 'pending'", id).run();
    return res.meta.changes === 1;
  }

  async function findOwnedById(ownerId: string, id: string, now: number) {
    const r = await q(
      "SELECT * FROM traces WHERE id = ?1 AND owner_id = ?2 AND state = 'active' AND expires_at > ?3",
      id,
      ownerId,
      now,
    ).first<TraceRow>();
    return r ? rowToTrace(r) : null;
  }

  async function findPublicByShareToken(shareToken: string, now: number) {
    const r = await q(
      `SELECT * FROM traces WHERE share_token = ?1 AND state = 'active' AND visibility = 'unlisted_link'
         AND expires_at > ?2
         AND (owner_id IS NULL OR EXISTS (
           SELECT 1 FROM user_profiles p WHERE p.user_id = traces.owner_id AND p.status = 'active'))`,
      shareToken,
      now,
    ).first<TraceRow>();
    return r ? rowToTrace(r) : null;
  }

  function encodeCursor(sort: ListTracesQuery["sort"], r: TraceRow): string {
    const key = sort === "size_desc" ? r.compressed_bytes : r.created_at;
    return base64UrlEncode(utf8Encode(JSON.stringify([key, r.id])));
  }

  function decodeCursor(cursor: string): [number, string] {
    try {
      const v: unknown = JSON.parse(new TextDecoder().decode(base64UrlDecode(cursor)));
      if (Array.isArray(v) && typeof v[0] === "number" && typeof v[1] === "string") return [v[0], v[1]];
    } catch {
      // fall through
    }
    throw new ApiError("VALIDATION_ERROR", "Invalid cursor");
  }

  async function listByOwner(
    ownerId: string,
    query: ListTracesQuery,
    now: number,
  ): Promise<ListByOwnerResult> {
    const params: unknown[] = [ownerId, now];
    const next = (v: unknown) => `?${params.push(v)}`;
    const where = ["owner_id = ?1", "state = 'active'", "expires_at > ?2"];
    if (query.visibility) where.push(`visibility = ${next(query.visibility)}`);
    if (query.q) {
      // Not LIKE: D1 rejects patterns over 50 bytes. lower() folds ASCII only, exactly as LIKE does.
      const p = next(query.q);
      where.push(`(instr(lower(title), lower(${p})) > 0 OR instr(lower(description), lower(${p})) > 0)`);
    }
    if (query.tag)
      where.push(
        `EXISTS (SELECT 1 FROM json_each(traces.tags_json) WHERE json_each.value = ${next(query.tag)})`,
      );
    const keyCol = query.sort === "size_desc" ? "compressed_bytes" : "created_at";
    const asc = query.sort === "created_asc";
    if (query.cursor) {
      const [k, id] = decodeCursor(query.cursor);
      const kp = next(k);
      const ip = next(id);
      const cmp = asc ? ">" : "<";
      where.push(`(${keyCol} ${cmp} ${kp} OR (${keyCol} = ${kp} AND id ${cmp} ${ip}))`);
    }
    const dir = asc ? "ASC" : "DESC";
    const limitParam = next(query.limit + 1);
    const res = await q(
      `SELECT * FROM traces WHERE ${where.join(" AND ")} ORDER BY ${keyCol} ${dir}, id ${dir} LIMIT ${limitParam}`,
      ...params,
    ).all<TraceRow>();
    const rows = res.results;
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(rowToTrace),
      nextCursor: rows.length > query.limit && last ? encodeCursor(query.sort, last) : null,
    };
  }

  // Metadata edits shared by `updateOwned` and `extendExpiryOwned`; binds ?1..?8.
  const PATCH_SET = `title = COALESCE(?3, title),
         description = COALESCE(?4, description),
         tags_json = COALESCE(?5, tags_json),
         visibility = COALESCE(?6, visibility),
         share_token = CASE ?6 WHEN 'private' THEN NULL WHEN 'unlisted_link' THEN COALESCE(share_token, ?7) ELSE share_token END,
         updated_at = ?8`;
  // A visibility written by a newer build is never overwritten (and such a row could not be returned anyway).
  const KNOWN_VISIBILITY = `visibility IN (${VisibilitySchema.options.map((v) => `'${v}'`).join(", ")})`;
  const PATCH_WHERE = `id = ?1 AND owner_id = ?2 AND state = 'active' AND expires_at > ?8 AND ${KNOWN_VISIBILITY}`;
  const patchParams = (ownerId: string, id: string, patch: UpdateOwnedInput, now: number) => [
    id,
    ownerId,
    patch.title ?? null,
    patch.description ?? null,
    patch.tags ? JSON.stringify(patch.tags) : null,
    patch.visibility ?? null,
    patch.visibility === "unlisted_link" ? mintToken() : null,
    now,
  ];

  async function updateOwned(ownerId: string, id: string, patch: UpdateOwnedInput, now: number) {
    const r = await q(
      `UPDATE traces SET ${PATCH_SET} WHERE ${PATCH_WHERE} RETURNING *`,
      ...patchParams(ownerId, id, patch, now),
    ).first<TraceRow>();
    return r ? rowToTrace(r) : null;
  }

  async function extendExpiryOwned(ownerId: string, id: string, patch: UpdateOwnedInput, now: number) {
    // One statement: the owner's tier is read here, not taken from the request, so a tier change cannot be raced.
    // Live usage is counted exactly as the upload reservation counts it (pending + active). On a tier whose traces
    // never expire the quota test is skipped and the expiry is already the maximum.
    const OWNER_TIER = "(SELECT tier FROM user_profiles WHERE user_id = ?2)";
    const LIVE = "FROM traces o WHERE o.owner_id = ?2 AND o.state IN ('pending','active')";
    const r = await q(
      `UPDATE traces SET expires_at = MAX(expires_at, ${expiryForTierSql(OWNER_TIER, "?8")}), ${PATCH_SET}
       WHERE ${PATCH_WHERE}
         AND (${normalizedTierSql(OWNER_TIER)} NOT IN (${FINITE_TIERS_SQL})
              OR ((SELECT COUNT(*) ${LIVE}) <= ${tierLimitSql(OWNER_TIER, "maxStoredTraces", UNLIMITED)}
                  AND (SELECT COALESCE(SUM(o.compressed_bytes), 0) ${LIVE})
                      <= ${tierLimitSql(OWNER_TIER, "maxTotalBytes", UNLIMITED)}))
       RETURNING *`,
      ...patchParams(ownerId, id, patch, now),
    ).first<TraceRow>();
    if (r) return rowToTrace(r);
    // Nothing changed: tell "over quota" apart from "no such trace".
    const editable = await q(
      `SELECT 1 AS found FROM traces
       WHERE id = ?1 AND owner_id = ?2 AND state = 'active' AND expires_at > ?3 AND ${KNOWN_VISIBILITY}`,
      id,
      ownerId,
      now,
    ).first<{ found: number }>();
    return editable ? "quota_exceeded" : null;
  }

  async function rotateShareToken(ownerId: string, id: string, now: number) {
    const r = await q(
      `UPDATE traces SET share_token = ?3, updated_at = ?4
       WHERE id = ?1 AND owner_id = ?2 AND state = 'active' AND visibility = 'unlisted_link' AND expires_at > ?4
       RETURNING *`,
      id,
      ownerId,
      mintToken(),
      now,
    ).first<TraceRow>();
    return r ? rowToTrace(r) : null;
  }

  async function softDeleteTrace(input: { id: string; now: number; includeQuarantined?: boolean }) {
    const row = await findById(input.id);
    if (!row) return null;
    const prev = row.state;
    if (prev !== "active" && !(prev === "quarantined" && input.includeQuarantined)) return null;
    const stmts = [];
    if (prev === "active") stmts.push(q(decrementQuotaSql(), input.id, input.now));
    stmts.push(
      q(
        `UPDATE traces SET state = 'deleted', deleted_at = ?2, updated_at = ?2, ${SCRUB_SET}
         WHERE id = ?1 AND state = ?3 RETURNING r2_key, owner_id, sha256`,
        input.id,
        input.now,
        prev,
      ),
    );
    const results = await db.batch<{ r2_key: string; owner_id: string | null; sha256: string }>(stmts);
    const hit = results[results.length - 1]?.results[0];
    return hit
      ? ({
          id: input.id,
          r2Key: hit.r2_key,
          ownerId: hit.owner_id,
          sha256: hit.sha256,
          previousState: prev,
        } satisfies DeletedTraceInfo)
      : null;
  }

  async function markPurgedBatch(ids: string[], now: number): Promise<number> {
    if (ids.length === 0) return 0;
    const stmts = chunk(ids, MAX_IN_PARAMS).map((part) =>
      q(
        `UPDATE traces SET r2_purged_at = ?1, updated_at = ?1
         WHERE state = 'deleted' AND r2_purged_at IS NULL AND id IN (${placeholders(part.length, 2)})`,
        now,
        ...part,
      ),
    );
    const results = await db.batch(stmts);
    return results.reduce((n, r) => n + r.meta.changes, 0);
  }

  async function quarantineTrace(input: {
    id: string;
    newR2Key: string;
    reason: string;
    now: number;
  }): Promise<QuarantineResult> {
    const row = await findById(input.id);
    if (!row) return { ok: false, reason: "not_found" };
    if (row.state !== "active") return { ok: false, reason: "not_active" };
    const results = await db.batch<TraceRow>([
      q(decrementQuotaSql(), input.id, input.now),
      q(
        `UPDATE traces SET state = 'quarantined', r2_key = ?3, share_token = NULL, quarantined_at = ?2,
           quarantine_reason = ?4, updated_at = ?2
         WHERE id = ?1 AND state = 'active' AND r2_key = ?5 RETURNING *`,
        input.id,
        input.now,
        input.newR2Key,
        input.reason,
        row.r2Key,
      ),
    ]);
    const hit = results[1]?.results[0];
    return hit
      ? { ok: true, trace: rowToTrace(hit), oldR2Key: row.r2Key }
      : { ok: false, reason: "not_active" };
  }

  async function restoreQuarantinedTrace(input: {
    id: string;
    newR2Key: string;
    now: number;
  }): Promise<RestoreResult> {
    const row = await findById(input.id);
    if (!row) return { ok: false, reason: "not_found" };
    if (row.state !== "quarantined") return { ok: false, reason: "not_quarantined" };
    if (!row.ownerId) return { ok: false, reason: "no_owner" };
    const owner = await q("SELECT status FROM user_profiles WHERE user_id = ?1", row.ownerId).first<{
      status: string;
    }>();
    if (owner?.status !== "active") return { ok: false, reason: "owner_unavailable" };
    const results = await db.batch<TraceRow>([
      q(
        // The expiry is decided here, from the owner's tier at this moment, so a concurrent downgrade cannot leave
        // a never-expiring trace on a Free account.
        `UPDATE traces SET state = 'active', visibility = 'private', share_token = NULL, r2_key = ?3,
           expires_at = ${expiryForTierSql("(SELECT tier FROM user_profiles WHERE user_id = ?5)", "?2")},
           quarantined_at = NULL, quarantine_reason = NULL, updated_at = ?2
         WHERE id = ?1 AND state = 'quarantined' AND r2_key = ?4 AND owner_id = ?5
           AND EXISTS (SELECT 1 FROM user_profiles WHERE user_id = ?5 AND status = 'active') RETURNING *`,
        input.id,
        input.now,
        input.newR2Key,
        row.r2Key,
        row.ownerId,
      ),
      q(
        `UPDATE user_profiles SET
           quota_used_bytes = quota_used_bytes + ?3, quota_trace_count = quota_trace_count + 1, updated_at = ?2
         WHERE user_id = ?1 AND changes() > 0`,
        row.ownerId,
        input.now,
        row.compressedBytes,
      ),
    ]);
    const hit = results[0]?.results[0];
    return hit
      ? { ok: true, trace: rowToTrace(hit), oldR2Key: row.r2Key }
      : { ok: false, reason: "not_quarantined" };
  }

  async function listStalePendingBatch(now: number, limit = CRON_BATCH_SIZE): Promise<PurgeCandidate[]> {
    const res = await q(
      "SELECT id, r2_key FROM traces WHERE state = 'pending' AND created_at < ?1 ORDER BY created_at LIMIT ?2",
      now - PENDING_UPLOAD_TTL_MS - PENDING_REAP_GRACE_MS,
      limit,
    ).all<{ id: string; r2_key: string }>();
    return res.results.map((r) => ({ id: r.id, r2Key: r.r2_key }));
  }

  async function reapStalePendingBatch(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const stmts = chunk(ids, MAX_IN_PARAMS).map((part) =>
      q(`DELETE FROM traces WHERE state = 'pending' AND id IN (${placeholders(part.length)})`, ...part),
    );
    return (await db.batch(stmts)).reduce((n, r) => n + r.meta.changes, 0);
  }

  async function expireOverdueBatch(now: number, limit = CRON_BATCH_SIZE): Promise<DeletedTraceInfo[]> {
    const cands = await q(
      "SELECT id FROM traces WHERE state = 'active' AND expires_at < ?1 ORDER BY expires_at LIMIT ?2",
      now,
      limit,
    ).all<{ id: string }>();
    if (cands.results.length === 0) return [];
    const guard = " AND expires_at < ?3";
    const stmts = [];
    const updateIdx: number[] = [];
    for (const { id } of cands.results) {
      stmts.push(q(decrementQuotaSql(guard), id, now, now));
      updateIdx.push(stmts.length);
      stmts.push(
        q(
          `UPDATE traces SET state = 'deleted', deleted_at = ?2, updated_at = ?2, ${SCRUB_SET}
           WHERE id = ?1 AND state = 'active' AND expires_at < ?3 RETURNING id, r2_key, owner_id, sha256`,
          id,
          now,
          now,
        ),
      );
    }
    const results = await db.batch<{ id: string; r2_key: string; owner_id: string | null; sha256: string }>(
      stmts,
    );
    const out: DeletedTraceInfo[] = [];
    for (const i of updateIdx) {
      const hit = results[i]?.results[0];
      if (hit)
        out.push({
          id: hit.id,
          r2Key: hit.r2_key,
          ownerId: hit.owner_id,
          sha256: hit.sha256,
          previousState: "active",
        });
    }
    return out;
  }

  async function listPendingPurgeBatch(
    limit = CRON_BATCH_SIZE,
    after?: { deletedAt: number; id: string } | null,
  ) {
    const res = after
      ? await q(
          `SELECT id, r2_key, deleted_at FROM traces
           WHERE state = 'deleted' AND r2_purged_at IS NULL AND (deleted_at > ?1 OR (deleted_at = ?1 AND id > ?2))
           ORDER BY deleted_at, id LIMIT ?3`,
          after.deletedAt,
          after.id,
          limit,
        ).all<{ id: string; r2_key: string; deleted_at: number }>()
      : await q(
          `SELECT id, r2_key, deleted_at FROM traces WHERE state = 'deleted' AND r2_purged_at IS NULL
           ORDER BY deleted_at, id LIMIT ?1`,
          limit,
        ).all<{ id: string; r2_key: string; deleted_at: number }>();
    return res.results.map((r) => ({ id: r.id, r2Key: r.r2_key, deletedAt: r.deleted_at }));
  }

  async function purgeOldDeletedMetadata(now: number, limit = CRON_BATCH_SIZE): Promise<number> {
    const res = await q(
      `DELETE FROM traces WHERE id IN (
         SELECT id FROM traces WHERE state = 'deleted' AND r2_purged_at IS NOT NULL AND r2_purged_at < ?1 LIMIT ?2)`,
      now - DELETED_METADATA_RETENTION_MS,
      limit,
    ).run();
    return res.meta.changes;
  }

  async function pruneCounters(now: number) {
    const [d, h] = await db.batch([
      q("DELETE FROM daily_upload_counters WHERE utc_day < ?1", utcDay(now - 7 * DAY_MS)),
      q("DELETE FROM hourly_report_counters WHERE utc_hour < ?1", utcHour(now - 48 * 60 * 60 * 1000)),
    ]);
    return { daily: d?.meta.changes ?? 0, hourly: h?.meta.changes ?? 0 };
  }

  async function findQuotaDrift(limit = 100): Promise<QuotaDriftEntry[]> {
    const res = await q(
      `SELECT p.user_id AS user_id, p.quota_used_bytes AS cached_bytes, p.quota_trace_count AS cached_count,
              COALESCE(SUM(t.compressed_bytes), 0) AS actual_bytes, COUNT(t.id) AS actual_count
       FROM user_profiles p LEFT JOIN traces t ON t.owner_id = p.user_id AND t.state = 'active'
       GROUP BY p.user_id
       HAVING cached_bytes != actual_bytes OR cached_count != actual_count
       LIMIT ?1`,
      limit,
    ).all<{
      user_id: string;
      cached_bytes: number;
      cached_count: number;
      actual_bytes: number;
      actual_count: number;
    }>();
    return res.results.map((r) => ({
      userId: r.user_id,
      cachedBytes: r.cached_bytes,
      actualBytes: r.actual_bytes,
      cachedCount: r.cached_count,
      actualCount: r.actual_count,
    }));
  }

  async function findKnownR2Keys(r2Keys: string[]): Promise<Set<string>> {
    const known = new Set<string>();
    if (r2Keys.length === 0) return known;
    const results = await db.batch<{ r2_key: string }>(
      chunk(r2Keys, 90).map((part) =>
        q(`SELECT r2_key FROM traces WHERE r2_key IN (${placeholders(part.length)})`, ...part),
      ),
    );
    for (const r of results) for (const row of r.results) known.add(row.r2_key);
    return known;
  }

  async function getGlobalUsage(day: string): Promise<GlobalUsage> {
    // Paid (Pro) usage is quota-capped and paid for, so it does not count against the guardrail (PLAN §14.7).
    const PAID_USERS = `SELECT user_id FROM user_profiles WHERE tier IN (${PAID_TIERS_SQL})`;
    const [s, d] = await db.batch<{ v: number; paid?: number }>([
      q(
        `SELECT COALESCE(SUM(CASE WHEN owner_id IN (${PAID_USERS}) THEN 0 ELSE compressed_bytes END), 0) AS v,
                COALESCE(SUM(CASE WHEN owner_id IN (${PAID_USERS}) THEN compressed_bytes ELSE 0 END), 0) AS paid
         FROM traces WHERE state IN ('pending','active','quarantined')`,
      ),
      q(
        `SELECT COALESCE((SELECT SUM(count) FROM daily_upload_counters WHERE utc_day = ?1
                            AND actor_key NOT IN (SELECT 'u:' || user_id FROM user_profiles WHERE tier IN (${PAID_TIERS_SQL}))), 0)
              + (SELECT COUNT(*) FROM traces WHERE state = 'pending'
                   AND (owner_id IS NULL OR owner_id NOT IN (${PAID_USERS}))) AS v`,
        day,
      ),
    ]);
    return {
      storageBytes: s?.results[0]?.v ?? 0,
      dailyUploads: d?.results[0]?.v ?? 0,
      paidStorageBytes: s?.results[0]?.paid ?? 0,
    };
  }

  return {
    reservePendingRegistered,
    reservePendingAnonymous,
    activatePendingTrace,
    failPendingTrace,
    findById,
    findOwnedById,
    findPublicByShareToken,
    listByOwner,
    updateOwned,
    extendExpiryOwned,
    rotateShareToken,
    softDeleteTrace,
    markPurgedBatch,
    quarantineTrace,
    restoreQuarantinedTrace,
    listStalePendingBatch,
    reapStalePendingBatch,
    expireOverdueBatch,
    listPendingPurgeBatch,
    purgeOldDeletedMetadata,
    pruneCounters,
    findQuotaDrift,
    findKnownR2Keys,
    getGlobalUsage,
  };
}

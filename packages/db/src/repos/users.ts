import {
  type AdminRollups,
  actorKeyForUser,
  DAY_MS,
  EntitlementSourceSchema,
  normalizeUserTier,
  type PurgeCandidate,
  TraceStateSchema,
  type UserProfileWithUsage,
  type UserRepo,
  type UserStatus,
  UserStatusSchema,
} from "@vt/contracts";
import { PAID_TIERS_SQL } from "./shared";

// The effective grant shown to the user when several exist: Sponsors before a manual grant (PLAN §14.7).
const GRANT_ORDER =
  "CASE e.source WHEN 'github_sponsors' THEN 0 WHEN 'manual' THEN 1 ELSE 2 END, e.created_at DESC";
const shownGrant = (column: string): string =>
  `(SELECT e.${column} FROM entitlements e WHERE e.user_id = u.id AND e.status = 'active' AND e.tier = p.tier
       AND (?4 IS NULL OR e.current_period_end IS NULL OR e.current_period_end > ?4)
     ORDER BY ${GRANT_ORDER} LIMIT 1)`;

/** An unknown stored status fails closed: the account is treated as suspended (read-only). */
function parseStatus(stored: string): UserStatus {
  const parsed = UserStatusSchema.safeParse(stored);
  return parsed.success ? parsed.data : "suspended";
}

export function createUserRepo(db: D1Database): UserRepo {
  const q = (sql: string, ...params: unknown[]) => db.prepare(sql).bind(...params);

  async function ensureProfile(userId: string, now: number): Promise<void> {
    await q(
      `INSERT OR IGNORE INTO user_profiles (user_id, status, tier, quota_used_bytes, quota_trace_count, updated_at)
       VALUES (?1, 'active', 'free', 0, 0, ?2)`,
      userId,
      now,
    ).run();
  }

  async function getProfileWithUsage(
    userId: string,
    opts: { utcDay: string; isAdmin: boolean; now?: number },
  ): Promise<UserProfileWithUsage | null> {
    const r = await q(
      `SELECT u.id, u.name, u.email, u.image, p.status, p.tier, p.quota_used_bytes, p.quota_trace_count,
              ${shownGrant("source")} AS tier_source, ${shownGrant("last_verified_at")} AS tier_verified_at,
              EXISTS (SELECT 1 FROM accounts a WHERE a.user_id = u.id AND a.provider_id = 'github') AS github_linked,
              COALESCE((SELECT count FROM daily_upload_counters WHERE actor_key = ?3 AND utc_day = ?2), 0) AS daily_used
       FROM users u JOIN user_profiles p ON p.user_id = u.id WHERE u.id = ?1`,
      userId,
      opts.utcDay,
      actorKeyForUser(userId),
      opts.now ?? null,
    ).first<{
      id: string;
      name: string;
      email: string;
      image: string | null;
      status: string;
      tier: string;
      tier_source: string | null;
      tier_verified_at: number | null;
      github_linked: number;
      quota_used_bytes: number;
      quota_trace_count: number;
      daily_used: number;
    }>();
    if (!r) return null;
    const tier = normalizeUserTier(r.tier);
    const source = EntitlementSourceSchema.safeParse(r.tier_source);
    return {
      user: {
        id: r.id,
        name: r.name,
        email: r.email,
        image: r.image,
        isAdmin: opts.isAdmin,
        status: parseStatus(r.status),
        tier,
        tierSource: tier !== "free" && source.success ? source.data : null,
        tierVerifiedAt: tier !== "free" && source.success ? r.tier_verified_at : null,
        githubLinked: r.github_linked !== 0,
      },
      usage: {
        usedBytes: r.quota_used_bytes,
        traceCount: r.quota_trace_count,
        dailyUploadsUsed: r.daily_used,
      },
    };
  }

  async function setStatus(
    userId: string,
    status: Exclude<UserStatus, "deleting">,
    now: number,
  ): Promise<boolean> {
    const res = await q(
      // Only between the two statuses named here: a status a newer build wrote is left alone.
      "UPDATE user_profiles SET status = ?2, updated_at = ?3 WHERE user_id = ?1 AND status IN ('active', 'suspended') AND status <> ?2",
      userId,
      status,
      now,
    ).run();
    return res.meta.changes === 1;
  }

  async function revokeSessions(userId: string): Promise<number> {
    return (await q("DELETE FROM sessions WHERE user_id = ?1", userId).run()).meta.changes;
  }

  async function beginAccountDeletion(
    userId: string,
    now: number,
  ): Promise<{ toPurge: PurgeCandidate[] } | null> {
    // Every statement carries this guard, so the batch does nothing at all for an account whose status, or any of
    // whose traces' states, this build does not know (written by a newer build before a rollback).
    const known = (schema: { options: readonly string[] }) => schema.options.map((v) => `'${v}'`).join(", ");
    const GUARD = `EXISTS (SELECT 1 FROM user_profiles g WHERE g.user_id = ?1 AND g.status IN (${known(UserStatusSchema)}))
         AND NOT EXISTS (SELECT 1 FROM traces x WHERE x.owner_id = ?1 AND x.state NOT IN (${known(TraceStateSchema)}))`;
    const [flip, sel] = await db.batch<{ id: string; r2_key: string }>([
      // 1. Block concurrent uploads immediately (reservation predicate requires status='active').
      q(
        `UPDATE user_profiles SET status = 'deleting', updated_at = ?2 WHERE user_id = ?1 AND ${GUARD}`,
        userId,
        now,
      ),
      // 2. R2 objects still to delete (non-quarantined, not yet purged).
      q(
        `SELECT id, r2_key FROM traces WHERE owner_id = ?1 AND state != 'quarantined' AND r2_purged_at IS NULL
           AND ${GUARD}`,
        userId,
      ),
      // 3a. Soft-delete + orphan every non-quarantined row …
      q(
        `UPDATE traces SET state = 'deleted', deleted_at = COALESCE(deleted_at, ?2), updated_at = ?2,
           title = '[deleted]', description = '', tags_json = '[]', summary_json = '{}', share_token = NULL, owner_id = NULL
         WHERE owner_id = ?1 AND state != 'quarantined' AND ${GUARD}`,
        userId,
        now,
      ),
      // 3b. … and orphan quarantined rows (DMCA object + record preserved).
      q(
        `UPDATE traces SET owner_id = NULL, updated_at = ?2 WHERE owner_id = ?1 AND state = 'quarantined' AND ${GUARD}`,
        userId,
        now,
      ),
      // 4. Revoke CLI access tokens at once (kept last so the result indexes above stay put).
      q(`DELETE FROM api_tokens WHERE user_id = ?1 AND ${GUARD}`, userId),
    ]);
    if (!flip || flip.meta.changes === 0) return null;
    return { toPurge: (sel?.results ?? []).map((r) => ({ id: r.id, r2Key: r.r2_key })) };
  }

  async function finalizeAccountDeletion(userId: string): Promise<boolean> {
    // RETURNING, not meta.changes: cascaded deletes (sessions, accounts, profile) inflate the change count.
    const results = await db.batch<{ id: string }>([
      q("DELETE FROM daily_upload_counters WHERE actor_key = ?1", actorKeyForUser(userId)),
      q("DELETE FROM users WHERE id = ?1 RETURNING id", userId),
    ]);
    return (results[1]?.results.length ?? 0) === 1;
  }

  async function getAdminOverviewRollups(now: number): Promise<AdminRollups> {
    const one = <T>(r: { results: T[] } | undefined): T | undefined => r?.results[0];
    const [users, traces, storage, top] = await db.batch<Record<string, number | string>>([
      q(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(created_at >= ?1), 0) AS new24h,
                COALESCE(SUM(created_at >= ?2), 0) AS new7d,
                COALESCE(SUM(created_at >= ?3), 0) AS new30d
         FROM users`,
        now - DAY_MS,
        now - 7 * DAY_MS,
        now - 30 * DAY_MS,
      ),
      q(
        `SELECT COALESCE(SUM(state = 'active'), 0) AS active,
                COALESCE(SUM(state = 'pending'), 0) AS pending,
                COALESCE(SUM(state = 'quarantined'), 0) AS quarantined,
                COALESCE(SUM(state = 'deleted' AND r2_purged_at IS NULL), 0) AS pending_purge
         FROM traces`,
      ),
      q(
        `SELECT COALESCE(SUM(compressed_bytes), 0) AS total,
                COALESCE(SUM(CASE WHEN actor_key LIKE 'ip:%' THEN compressed_bytes ELSE 0 END), 0) AS anon,
                COALESCE(SUM(CASE WHEN owner_id IN (SELECT user_id FROM user_profiles WHERE tier IN (${PAID_TIERS_SQL}))
                                  THEN compressed_bytes ELSE 0 END), 0) AS pro
         FROM traces WHERE state IN ('pending', 'active', 'quarantined')`,
      ),
      q(
        `SELECT p.user_id AS user_id, u.email AS email, p.quota_used_bytes AS used, p.quota_trace_count AS n,
                p.status AS status
         FROM user_profiles p JOIN users u ON u.id = p.user_id
         ORDER BY p.quota_used_bytes DESC, p.user_id LIMIT 20`,
      ),
    ]);
    const u = one(users);
    const t = one(traces);
    const s = one(storage);
    const total = Number(s?.total ?? 0);
    const anon = Number(s?.anon ?? 0);
    return {
      users: {
        total: Number(u?.total ?? 0),
        new24h: Number(u?.new24h ?? 0),
        new7d: Number(u?.new7d ?? 0),
        new30d: Number(u?.new30d ?? 0),
      },
      traces: {
        active: Number(t?.active ?? 0),
        pending: Number(t?.pending ?? 0),
        quarantined: Number(t?.quarantined ?? 0),
        pendingPurge: Number(t?.pending_purge ?? 0),
      },
      storage: {
        totalBytes: total,
        anonBytes: anon,
        registeredBytes: total - anon,
        proBytes: Number(s?.pro ?? 0),
      },
      topUsers: (top?.results ?? []).map((r) => ({
        userId: String(r.user_id),
        email: String(r.email),
        usedBytes: Number(r.used),
        traceCount: Number(r.n),
        status: parseStatus(String(r.status)),
      })),
    };
  }

  return {
    ensureProfile,
    getProfileWithUsage,
    setStatus,
    revokeSessions,
    beginAccountDeletion,
    finalizeAccountDeletion,
    getAdminOverviewRollups,
  };
}

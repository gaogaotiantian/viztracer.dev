import {
  type ConfirmedSponsorship,
  DOWNGRADE_RETENTION_MS,
  type EntitlementRecord,
  type EntitlementRepairResult,
  type EntitlementRepo,
  NEVER_EXPIRES_AT,
  newId,
  normalizeUserTier,
  SPONSORS_UNCONFIRMED_GRACE_MS,
  SYSTEM_CONFIG_KEYS,
  USER_TIERS,
  type UserTier,
} from "@vt/contracts";
import {
  chunk,
  FINITE_TIERS_SQL,
  KNOWN_TIERS_SQL,
  NEVER_EXPIRING_TIERS_SQL,
  type RepoOptions,
} from "./shared";

interface EntitlementRow {
  id: string;
  user_id: string;
  source: string;
  tier: string;
  external_id: string | null;
  status: string;
  current_period_end: number | null;
  last_verified_at: number;
  created_at: number;
  updated_at: number;
}

function rowToEntitlement(r: EntitlementRow): EntitlementRecord {
  return {
    id: r.id,
    userId: r.user_id,
    source: r.source,
    tier: r.tier,
    externalId: r.external_id,
    status: r.status,
    currentPeriodEnd: r.current_period_end,
    lastVerifiedAt: r.last_verified_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** The one definition of an entitlement that currently counts (PLAN §14.7). `?1` is `now` in every statement here. */
const effective = (alias: string): string =>
  `${alias}.status = 'active' AND (${alias}.current_period_end IS NULL OR ${alias}.current_period_end > ?1)`;

/** True when the user holds an effective grant of a tier this build does not know: such a profile is left alone. */
const hasUnknownGrant = (userExpr: string): string =>
  `EXISTS (SELECT 1 FROM entitlements x WHERE x.user_id = ${userExpr} AND ${effective("x")}
     AND x.tier NOT IN (${KNOWN_TIERS_SQL}))`;

// Higher index in USER_TIERS = higher tier; 'free' (index 0) is the fallback, never granted by a row.
const TIER_RANK_SQL = `CASE e.tier ${USER_TIERS.map((t, i) => `WHEN '${t}' THEN ${i}`).join(" ")} END`;

/** The tier a profile should have: the highest known tier among its effective grants, else 'free'. */
const computedTier = (userExpr: string): string =>
  `COALESCE((SELECT e.tier FROM entitlements e WHERE e.user_id = ${userExpr} AND ${effective("e")}
     AND e.tier IN (${KNOWN_TIERS_SQL}) ORDER BY ${TIER_RANK_SQL} DESC LIMIT 1), 'free')`;

/** Profiles a repair statement may act on: a known cached tier from `tiersSql` and no unknown effective grant. */
const ownersWithTier = (tiersSql: string): string =>
  `SELECT p.user_id FROM user_profiles p WHERE p.tier IN (${tiersSql}) AND NOT ${hasUnknownGrant("p.user_id")}`;

/** Rows this build may rewrite: a row with a tier or status from a newer build is never touched (rollback safety). */
const ownRow = (prefix = ""): string =>
  `${prefix}tier IN (${KNOWN_TIERS_SQL}) AND ${prefix}status IN ('active', 'ended')`;
const OWN_ROW_SQL = ownRow();

/**
 * (a) Ending grants: manual grants past their end, and Sponsors grants no sync has confirmed for the grace period.
 * Only the hourly repair runs these. They never ride along with a confirmation or an admin
 * action: a half-finished sync must not end the sponsorships it has not reached yet.
 */
const END_SQL = [
  `UPDATE entitlements SET status = 'ended', updated_at = ?1
   WHERE status = 'active' AND source = 'manual' AND ${OWN_ROW_SQL}
     AND current_period_end IS NOT NULL AND current_period_end <= ?1`,
  `UPDATE entitlements SET status = 'ended', updated_at = ?1
   WHERE status = 'active' AND source = 'github_sponsors' AND ${OWN_ROW_SQL}
     AND last_verified_at < ?1 - ${SPONSORS_UNCONFIRMED_GRACE_MS}`,
] as const;

/**
 * Set-based and idempotent; every entitlement change runs these in its own batch, and the hourly repair runs them
 * after END_SQL. Order matters: recompute cached tiers, then fix trace expiries from the new tiers.
 */
const RECOMPUTE_SQL = [
  // (b) Cached tier. Only known tiers are rewritten, so an older build never touches a tier it has not heard of.
  `UPDATE user_profiles SET tier = ${computedTier("user_profiles.user_id")}, updated_at = ?1
   WHERE tier IN (${KNOWN_TIERS_SQL}) AND NOT ${hasUnknownGrant("user_profiles.user_id")}
     AND tier <> ${computedTier("user_profiles.user_id")}`,
  // Upgrade: un-expire what is still live. Already-expired rows stay expired (their share links must stay dead).
  `UPDATE traces SET expires_at = ${NEVER_EXPIRES_AT}
   WHERE expires_at <> ${NEVER_EXPIRES_AT} AND (state = 'pending' OR (state = 'active' AND expires_at > ?1))
     AND owner_id IN (${ownersWithTier(NEVER_EXPIRING_TIERS_SQL)})`,
  // (c) Downgrade: a never-expiring trace of an account that is explicitly on a finite-retention tier gets 60 days.
  `UPDATE traces SET expires_at = ?1 + ${DOWNGRADE_RETENTION_MS}
   WHERE expires_at = ${NEVER_EXPIRES_AT} AND state IN ('pending', 'active')
     AND owner_id IN (${ownersWithTier(FINITE_TIERS_SQL)})`,
] as const;

// Sponsors per batch; the recompute statements ride along in each one.
const CONFIRM_CHUNK = 40;

export function createEntitlementRepo(db: D1Database, opts: RepoOptions = {}): EntitlementRepo {
  const mintId = opts.newId ?? ((prefix, now) => newId(prefix, now));
  const q = (sql: string, ...params: unknown[]) => db.prepare(sql).bind(...params);
  const recomputeStatements = (now: number) => RECOMPUTE_SQL.map((sql) => q(sql, now));

  async function confirmSponsorships(
    sponsorships: ConfirmedSponsorship[],
    clock: () => number,
    observedAt?: number,
  ): Promise<number> {
    let matched = 0;
    for (const part of chunk(sponsorships, CONFIRM_CHUNK)) {
      // Read per batch: an upgrade dated earlier than it really happens would un-expire a trace that expired in
      // between, and revive its share link.
      const now = clock();
      const results = await db.batch([
        ...part.map((s) =>
          // The owner comes from the GitHub link as it is NOW, inside the statement, so overlapping runs cannot write
          // a stale user. `last_verified_at` only moves forward, and an ended row comes back only on a newer
          // observation than the one that ended it. An existing row keeps its tier, and a row a newer build wrote
          // (unknown tier or status) is left exactly as it is.
          q(
            `INSERT INTO entitlements (id, user_id, source, tier, external_id, status, current_period_end,
                                       last_verified_at, created_at, updated_at)
             SELECT ?2, a.user_id, 'github_sponsors', 'pro', ?3, 'active', NULL, ?5, ?1, ?1
             FROM accounts a WHERE a.provider_id = 'github' AND a.account_id = ?4
             ON CONFLICT (source, external_id) DO UPDATE SET
               user_id = excluded.user_id,
               status = CASE WHEN excluded.last_verified_at > entitlements.last_verified_at THEN 'active'
                             ELSE entitlements.status END,
               last_verified_at = MAX(entitlements.last_verified_at, excluded.last_verified_at),
               updated_at = MAX(entitlements.updated_at, excluded.updated_at)
             WHERE ${ownRow("entitlements.")}`,
            now,
            mintId("ent", now),
            s.sponsorshipId,
            s.githubUserId,
            observedAt ?? now,
          ),
        ),
        // Same batch: recompute the new owner and, set-based, any previous owner (PLAN §14.7).
        ...recomputeStatements(now),
      ]);
      for (const r of results.slice(0, part.length)) matched += r.meta.changes > 0 ? 1 : 0;
    }
    return matched;
  }

  // An already-ended row is stamped too: a slower sync that read GitHub before this must not reactivate it.
  async function endSponsorship(input: {
    sponsorshipId: string;
    observedAt: number;
    now: number;
  }): Promise<boolean> {
    const results = await db.batch([
      q(
        `UPDATE entitlements SET status = 'ended', last_verified_at = ?2, updated_at = ?1
         WHERE source = 'github_sponsors' AND external_id = ?3
           AND last_verified_at < ?2 AND ${OWN_ROW_SQL}`,
        input.now,
        input.observedAt,
        input.sponsorshipId,
      ),
      ...recomputeStatements(input.now),
    ]);
    return (results[0]?.meta.changes ?? 0) > 0;
  }

  async function grantManual(input: {
    userId: string;
    tier: UserTier;
    expiresAt: number | null;
    adminId: string;
    reason: string;
    now: number;
  }): Promise<EntitlementRecord | null> {
    const results = await db.batch<EntitlementRow>([
      q(
        `INSERT INTO entitlements (id, user_id, source, tier, external_id, status, current_period_end,
                                   last_verified_at, created_at, updated_at)
         SELECT ?2, p.user_id, 'manual', ?3, NULL, 'active', ?4, ?1, ?1, ?1
         FROM user_profiles p WHERE p.user_id = ?5
         RETURNING *`,
        input.now,
        mintId("ent", input.now),
        input.tier,
        input.expiresAt,
        input.userId,
      ),
      q(
        `INSERT INTO moderation_audit_log (id, admin_id, action, target_id, reason, created_at)
         SELECT ?2, ?3, 'grant_entitlement', ?4, ?5, ?1 WHERE changes() > 0`,
        input.now,
        mintId("aud", input.now),
        input.adminId,
        input.userId,
        input.reason,
      ),
      ...recomputeStatements(input.now),
    ]);
    const row = results[0]?.results[0];
    return row ? rowToEntitlement(row) : null;
  }

  async function revokeManual(input: {
    id: string;
    adminId: string;
    reason: string;
    now: number;
  }): Promise<EntitlementRecord | null> {
    const results = await db.batch<EntitlementRow>([
      q(
        `UPDATE entitlements SET status = 'ended', updated_at = ?1
         WHERE id = ?2 AND source = 'manual' AND status = 'active' AND ${OWN_ROW_SQL} RETURNING *`,
        input.now,
        input.id,
      ),
      q(
        `INSERT INTO moderation_audit_log (id, admin_id, action, target_id, reason, created_at)
         SELECT ?2, ?3, 'revoke_entitlement', e.user_id, ?4, ?1 FROM entitlements e
         WHERE e.id = ?5 AND changes() > 0`,
        input.now,
        mintId("aud", input.now),
        input.adminId,
        input.reason,
        input.id,
      ),
      ...recomputeStatements(input.now),
    ]);
    const row = results[0]?.results[0];
    return row ? rowToEntitlement(row) : null;
  }

  async function listByUser(userId: string): Promise<EntitlementRecord[]> {
    const res = await q(
      "SELECT * FROM entitlements WHERE user_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 100",
      userId,
    ).all<EntitlementRow>();
    return res.results.map(rowToEntitlement);
  }

  async function getTier(userId: string): Promise<UserTier | null> {
    const r = await q("SELECT tier FROM user_profiles WHERE user_id = ?1", userId).first<{ tier: string }>();
    return r ? normalizeUserTier(r.tier) : null;
  }

  async function repair(now: number): Promise<EntitlementRepairResult> {
    const results = await db.batch([...END_SQL.map((sql) => q(sql, now)), ...recomputeStatements(now)]);
    const n = (i: number) => results[i]?.meta.changes ?? 0;
    return { ended: n(0) + n(1), tierChanges: n(2), tracesAdjusted: n(3) + n(4) };
  }

  async function countActive(source: string): Promise<number> {
    const r = await q(
      "SELECT COUNT(*) AS n FROM entitlements WHERE source = ?1 AND status = 'active'",
      source,
    ).first<{ n: number }>();
    return r?.n ?? 0;
  }

  async function tryAcquireSync(now: number, minIntervalMs: number): Promise<boolean> {
    const res = await q(
      `INSERT INTO system_config (key, value_json, updated_at) VALUES (?1, '{}', ?2)
       ON CONFLICT (key) DO UPDATE SET updated_at = excluded.updated_at
       WHERE system_config.updated_at <= ?2 - ?3`,
      SYSTEM_CONFIG_KEYS.sponsorsSync,
      now,
      minIntervalMs,
    ).run();
    return res.meta.changes === 1;
  }

  return {
    confirmSponsorships,
    endSponsorship,
    grantManual,
    revokeManual,
    listByUser,
    getTier,
    repair,
    countActive,
    tryAcquireSync,
  };
}

import {
  DAY_MS,
  DOWNGRADE_RETENTION_MS,
  NEVER_EXPIRES_AT,
  SPONSORS_UNCONFIRMED_GRACE_MS,
  TIER_LIMITS,
} from "@vt/contracts";
import { seedTrace, seedUser } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { count, DAY, db, NOW, registeredInput, repos } from "./helpers";

const HOUR = 60 * 60 * 1000;
let seq = 0;

async function linkGithub(userId: string, githubUserId: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO accounts (id, user_id, provider_id, account_id, created_at, updated_at) VALUES (?1, ?2, 'github', ?3, ?4, ?4)",
    )
    .bind(`acc_${++seq}`, userId, githubUserId, NOW)
    .run();
}

const tierOf = (userId: string) => repos.entitlements.getTier(userId);
const expiryOf = async (id: string) => (await repos.traces.findById(id))?.expiresAt;
const grantPro = (userId: string, now = NOW, expiresAt: number | null = null) =>
  repos.entitlements.grantManual({ userId, tier: "pro", expiresAt, adminId: "adm", reason: "test", now });

describe("entitlements drive the cached tier (PLAN §14.7)", () => {
  it("manual grant and revoke change the tier, trace expiries and the audit log in one step", async () => {
    const uid = await seedUser(db);
    const live = await seedTrace(db, { ownerId: uid, expiresAt: NOW + DAY_MS });
    const pending = await seedTrace(db, { ownerId: uid, state: "pending", expiresAt: NOW + DAY_MS });
    // Already expired but not yet purged: an upgrade must not bring it (or its share link) back.
    const expired = await seedTrace(db, { ownerId: uid, expiresAt: NOW - 1 });
    const stranger = await seedTrace(db, { ownerId: await seedUser(db), expiresAt: NOW + DAY_MS });

    const grant = await grantPro(uid);
    expect(grant).toMatchObject({ userId: uid, source: "manual", tier: "pro", status: "active" });
    expect(await tierOf(uid)).toBe("pro");
    expect(await expiryOf(live)).toBe(NEVER_EXPIRES_AT);
    expect(await expiryOf(pending)).toBe(NEVER_EXPIRES_AT);
    expect(await expiryOf(expired)).toBe(NOW - 1);
    expect(await expiryOf(stranger)).toBe(NOW + DAY_MS);
    expect((await repos.users.getProfileWithUsage(uid, { utcDay: DAY, isAdmin: false }))?.user).toMatchObject(
      { tier: "pro", tierSource: "manual", tierVerifiedAt: NOW },
    );
    expect((await repos.moderation.listAuditLog(5))[0]).toMatchObject({
      action: "grant_entitlement",
      adminId: "adm",
      targetId: uid,
    });

    const later = NOW + 5 * DAY_MS;
    const revoke = (id: string) =>
      repos.entitlements.revokeManual({ id, adminId: "adm", reason: "done", now: later });
    expect(await revoke(grant?.id ?? "")).toMatchObject({ status: "ended" });
    expect(await revoke(grant?.id ?? "")).toBeNull(); // already ended
    expect(await tierOf(uid)).toBe("free");
    // Every formerly never-expiring trace gets 60 days; nothing is deleted on the spot.
    expect(await expiryOf(live)).toBe(later + DOWNGRADE_RETENTION_MS);
    expect(await expiryOf(pending)).toBe(later + DOWNGRADE_RETENTION_MS);
    expect((await repos.users.getProfileWithUsage(uid, { utcDay: DAY, isAdmin: false }))?.user).toMatchObject(
      { tier: "free", tierSource: null, tierVerifiedAt: null },
    );
    expect(await grantPro("usr_missing")).toBeNull();
    expect(await count("SELECT COUNT(*) AS c FROM moderation_audit_log WHERE target_id = ?1", uid)).toBe(2);
  });

  it("a manual grant with an end date stops counting at that moment, and the repair records it", async () => {
    const uid = await seedUser(db);
    await grantPro(uid, NOW, NOW + DAY_MS);
    expect(await tierOf(uid)).toBe("pro");
    await repos.entitlements.repair(NOW + DAY_MS - 1);
    expect(await tierOf(uid)).toBe("pro");
    await repos.entitlements.repair(NOW + DAY_MS);
    expect(await repos.entitlements.listByUser(uid)).toMatchObject([{ status: "ended" }]);
    expect(await tierOf(uid)).toBe("free");
  });

  it("ends one sponsorship on request; overlapping syncs are ordered by when they read GitHub", async () => {
    const sponsor = await seedUser(db);
    await linkGithub(sponsor, "1501");
    const trace = await seedTrace(db, { ownerId: sponsor, expiresAt: NOW + DAY_MS });
    const confirm = (observedAt: number, sponsorshipId = "S_end") =>
      repos.entitlements.confirmSponsorships(
        [{ githubUserId: "1501", sponsorshipId }],
        () => NOW + 10 * HOUR,
        observedAt,
      );
    const end = (observedAt: number, sponsorshipId = "S_end") =>
      repos.entitlements.endSponsorship({ sponsorshipId, observedAt, now: NOW + 10 * HOUR });

    await confirm(NOW + 2 * HOUR);
    // An older read, or another sponsorship's event, ends nothing.
    expect(await end(NOW + HOUR)).toBe(false);
    expect(await end(NOW + 3 * HOUR, "S_unknown")).toBe(false);
    expect(await tierOf(sponsor)).toBe("pro");

    expect(await end(NOW + 4 * HOUR)).toBe(true);
    expect(await tierOf(sponsor)).toBe("free");
    expect(await expiryOf(trace)).toBe(NOW + 10 * HOUR + DOWNGRADE_RETENTION_MS);
    // A sync that read GitHub before the cancellation but writes after it must not bring Pro back.
    await confirm(NOW + 3 * HOUR);
    expect(await tierOf(sponsor)).toBe("free");
    // The same when the row had already ended before the cancellation arrived.
    expect(await end(NOW + 6 * HOUR)).toBe(true);
    await confirm(NOW + 5 * HOUR);
    expect(await tierOf(sponsor)).toBe("free");
    // Sponsoring again does.
    await confirm(NOW + 7 * HOUR);
    expect(await tierOf(sponsor)).toBe("pro");
  });

  it("the Sponsors sync only confirms; a sponsorship ends after 72 hours without confirmation", async () => {
    const sponsor = await seedUser(db);
    await linkGithub(sponsor, "1001");
    const confirm = (now: number, sponsorshipId = "S_1", githubUserId = "1001") =>
      repos.entitlements.confirmSponsorships([{ githubUserId, sponsorshipId }], () => now);

    // A sponsor who is not a viztracer.dev user leaves nothing behind.
    expect(await confirm(NOW, "S_other", "9999")).toBe(0);
    expect(await count("SELECT COUNT(*) AS c FROM entitlements WHERE external_id = 'S_other'")).toBe(0);

    expect(await confirm(NOW)).toBe(1);
    expect(await tierOf(sponsor)).toBe("pro");
    expect(await confirm(NOW + HOUR)).toBe(1);
    // An overlapping, older run finishing late never moves the confirmation time backwards.
    await confirm(NOW - HOUR);
    expect(await repos.entitlements.listByUser(sponsor)).toMatchObject([
      { source: "github_sponsors", externalId: "S_1", status: "active", lastVerifiedAt: NOW + HOUR },
    ]);

    // Confirming someone else, or an admin action, never ends a sponsorship the sync has not reached yet: only the
    // hourly repair ends grants.
    const longAfter = NOW + HOUR + SPONSORS_UNCONFIRMED_GRACE_MS + DAY_MS;
    await confirm(longAfter, "S_other", "9999");
    await grantPro(await seedUser(db), longAfter);
    expect(await tierOf(sponsor)).toBe("pro");

    // A sync that sees nobody (outage, wrong token, empty page) changes nothing …
    expect(await repos.entitlements.confirmSponsorships([], () => NOW + 2 * HOUR)).toBe(0);
    const lastSeen = NOW + HOUR;
    await repos.entitlements.repair(lastSeen + SPONSORS_UNCONFIRMED_GRACE_MS);
    expect(await tierOf(sponsor)).toBe("pro");
    // … only 72 hours without a confirmation ends it.
    await repos.entitlements.repair(lastSeen + SPONSORS_UNCONFIRMED_GRACE_MS + 1);
    expect(await repos.entitlements.listByUser(sponsor)).toMatchObject([{ status: "ended" }]);
    expect(await tierOf(sponsor)).toBe("free");
    // Seen again (the sponsor fixed their card): Pro is back on the same row.
    await confirm(lastSeen + SPONSORS_UNCONFIRMED_GRACE_MS + HOUR);
    expect(await tierOf(sponsor)).toBe("pro");
    expect(await count("SELECT COUNT(*) AS c FROM entitlements WHERE user_id = ?1", sponsor)).toBe(1);
  });

  it("a sponsorship follows the GitHub link: moving the link moves Pro, never duplicates it", async () => {
    const first = await seedUser(db);
    const second = await seedUser(db);
    await linkGithub(first, "2002");
    const kept = await seedTrace(db, { ownerId: first, expiresAt: NOW + DAY_MS });
    const confirm = (now: number) =>
      repos.entitlements.confirmSponsorships([{ githubUserId: "2002", sponsorshipId: "S_2" }], () => now);
    await confirm(NOW);
    expect([await tierOf(first), await tierOf(second)]).toEqual(["pro", "free"]);

    await db.prepare("UPDATE accounts SET user_id = ?1 WHERE account_id = '2002'").bind(second).run();
    // One batch: the row moves, the new owner is upgraded and the previous owner is repaired.
    await confirm(NOW + HOUR);
    expect([await tierOf(first), await tierOf(second)]).toEqual(["free", "pro"]);
    expect(await expiryOf(kept)).toBe(NOW + HOUR + DOWNGRADE_RETENTION_MS);
    expect(
      await count("SELECT COUNT(*) AS c FROM entitlements WHERE external_id = 'S_2' AND status = 'active'"),
    ).toBe(1);

    // Unlinked altogether: nothing confirms it any more, so it ends by age.
    await db.prepare("DELETE FROM accounts WHERE account_id = '2002'").run();
    expect(await confirm(NOW + 2 * HOUR)).toBe(0);
    await repos.entitlements.repair(NOW + HOUR + SPONSORS_UNCONFIRMED_GRACE_MS + 1);
    expect(await tierOf(second)).toBe("free");
  });

  it("a sync spanning several batches never revives a trace that expired while it ran", async () => {
    const sponsorships = [];
    for (let i = 0; i < 41; i++) sponsorships.push({ githubUserId: `70${i}`, sponsorshipId: `S_many_${i}` });
    // The 41st sponsor is confirmed in the second batch; their shared trace expires between the two batches.
    const last = await seedUser(db);
    await linkGithub(last, "7040");
    const expiring = await seedTrace(db, { ownerId: last, expiresAt: NOW + 100 });
    const alive = await seedTrace(db, { ownerId: last, expiresAt: NOW + DAY_MS });
    const times = [NOW, NOW + 200];
    expect(await repos.entitlements.confirmSponsorships(sponsorships, () => times.shift() ?? NOW + 200)).toBe(
      1,
    );
    expect(await tierOf(last)).toBe("pro");
    expect(await expiryOf(expiring)).toBe(NOW + 100);
    expect(await expiryOf(alive)).toBe(NEVER_EXPIRES_AT);
  });

  it("the repair fixes a wrong cache in both directions", async () => {
    const stalePro = await seedUser(db);
    const staleFree = await seedUser(db);
    const orphaned = await seedTrace(db, { ownerId: stalePro, expiresAt: NEVER_EXPIRES_AT });
    const finite = await seedTrace(db, { ownerId: staleFree, expiresAt: NOW + DAY_MS });
    await db.prepare("UPDATE user_profiles SET tier = 'pro' WHERE user_id = ?1").bind(stalePro).run();
    await db
      .prepare(
        `INSERT INTO entitlements (id, user_id, source, tier, external_id, status, current_period_end,
                                   last_verified_at, created_at, updated_at)
         VALUES ('ent_x', ?1, 'manual', 'pro', NULL, 'active', NULL, ?2, ?2, ?2)`,
      )
      .bind(staleFree, NOW)
      .run();
    await repos.entitlements.repair(NOW); // settle whatever earlier tests left behind
    await db.prepare("UPDATE user_profiles SET tier = 'pro' WHERE user_id = ?1").bind(stalePro).run();
    await db.prepare("UPDATE user_profiles SET tier = 'free' WHERE user_id = ?1").bind(staleFree).run();
    await db
      .prepare("UPDATE traces SET expires_at = ?2 WHERE id = ?1")
      .bind(orphaned, NEVER_EXPIRES_AT)
      .run();
    await db
      .prepare("UPDATE traces SET expires_at = ?2 WHERE id = ?1")
      .bind(finite, NOW + DAY_MS)
      .run();
    expect(await repos.entitlements.repair(NOW)).toEqual({ ended: 0, tierChanges: 2, tracesAdjusted: 2 });
    expect([await tierOf(stalePro), await tierOf(staleFree)]).toEqual(["free", "pro"]);
    expect(await expiryOf(orphaned)).toBe(NOW + DOWNGRADE_RETENTION_MS);
    expect(await expiryOf(finite)).toBe(NEVER_EXPIRES_AT);
    expect(await repos.entitlements.repair(NOW)).toEqual({ ended: 0, tierChanges: 0, tracesAdjusted: 0 });
  });

  it("a tier this build does not know (after a rollback) is never downgraded or expired", async () => {
    const uid = await seedUser(db);
    const trace = await seedTrace(db, { ownerId: uid, expiresAt: NEVER_EXPIRES_AT });
    const future = (id: string, tier: string) =>
      db
        .prepare(
          `INSERT INTO entitlements (id, user_id, source, tier, external_id, status, current_period_end,
                                     last_verified_at, created_at, updated_at)
           VALUES (?1, ?2, 'paddle', ?3, ?1, 'active', NULL, ?4, ?4, ?4)`,
        )
        .bind(id, uid, tier, NOW)
        .run();
    await future("sub_1", "power");
    // A Sponsors row a newer build moved to a tier this build does not know: confirming it, or letting it age, must
    // not rewrite it (the newer build would find its source of truth changed after a rollback).
    await linkGithub(uid, "3003");
    await db
      .prepare(
        `INSERT INTO entitlements (id, user_id, source, tier, external_id, status, current_period_end,
                                   last_verified_at, created_at, updated_at)
         VALUES ('ent_newer', ?1, 'github_sponsors', 'power', 'S_newer', 'active', NULL, ?2, ?2, ?2)`,
      )
      .bind(uid, NOW)
      .run();
    await repos.entitlements.confirmSponsorships(
      [{ githubUserId: "3003", sponsorshipId: "S_newer" }],
      () => NOW + HOUR,
    );
    await repos.entitlements.repair(NOW + 30 * DAY_MS);
    const kept = await repos.entitlements.listByUser(uid);
    expect(kept.find((e) => e.id === "ent_newer")).toMatchObject({
      tier: "power",
      status: "active",
      lastVerifiedAt: NOW,
    });
    expect(kept.find((e) => e.id === "sub_1")).toMatchObject({ tier: "power", status: "active" });
    await repos.entitlements.repair(NOW);
    for (const cached of ["power", "free", "pro"]) {
      await db.prepare("UPDATE user_profiles SET tier = ?2 WHERE user_id = ?1").bind(uid, cached).run();
      expect(await repos.entitlements.repair(NOW)).toEqual({ ended: 0, tierChanges: 0, tracesAdjusted: 0 });
      expect(
        await count("SELECT COUNT(*) AS c FROM user_profiles WHERE user_id = ?1 AND tier = ?2", uid, cached),
      ).toBe(1);
      expect(await expiryOf(trace)).toBe(NEVER_EXPIRES_AT);
    }
    // Until this build learns the name, the account simply gets Free limits.
    await db.prepare("UPDATE user_profiles SET tier = 'power' WHERE user_id = ?1").bind(uid).run();
    expect(await tierOf(uid)).toBe("free");
  });

  it("tier-dependent decisions are made in SQL, so a tier change cannot be raced", async () => {
    const uid = await seedUser(db);
    // The route authenticated the user as Pro, then the grant ended before the reservation.
    const stale = registeredInput(uid, {
      expectedTier: "pro",
      limits: TIER_LIMITS.pro,
      expiresAt: NEVER_EXPIRES_AT,
    });
    expect(await repos.traces.reservePendingRegistered(stale)).toEqual({ ok: false, code: "TIER_CHANGED" });
    expect(await count("SELECT COUNT(*) AS c FROM traces WHERE owner_id = ?1", uid)).toBe(0);

    await grantPro(uid);
    expect(await repos.traces.reservePendingRegistered(stale)).toEqual({ ok: true });
    expect(await repos.traces.reservePendingRegistered(registeredInput(uid))).toEqual({
      ok: false,
      code: "TIER_CHANGED",
    });

    // Restore takes its expiry from the owner's tier at that moment.
    const q = await seedTrace(db, { ownerId: uid, state: "quarantined" });
    const restored = await repos.traces.restoreQuarantinedTrace({ id: q, newR2Key: "traces/q", now: NOW });
    expect(restored.ok && restored.trace.expiresAt).toBe(NEVER_EXPIRES_AT);
  });

  it("the guardrail counts unpaid usage only, and the sync throttle is atomic", async () => {
    const free = await seedUser(db);
    const pro = await seedUser(db);
    await grantPro(pro);
    const before = await repos.traces.getGlobalUsage(DAY);
    const proBefore = (await repos.users.getAdminOverviewRollups(NOW)).storage.proBytes;
    await seedTrace(db, { ownerId: free, compressedBytes: 100 });
    await seedTrace(db, { ownerId: null, compressedBytes: 10 });
    await seedTrace(db, { ownerId: pro, compressedBytes: 5000 });
    await seedTrace(db, { ownerId: pro, state: "pending", compressedBytes: 7000 });
    const after = await repos.traces.getGlobalUsage(DAY);
    expect({
      storageBytes: after.storageBytes - before.storageBytes,
      dailyUploads: after.dailyUploads - before.dailyUploads,
      paidStorageBytes: after.paidStorageBytes - before.paidStorageBytes,
    }).toEqual({ storageBytes: 110, dailyUploads: 0, paidStorageBytes: 12_000 });
    expect((await repos.users.getAdminOverviewRollups(NOW)).storage.proBytes - proBefore).toBe(12_000);

    expect(await repos.entitlements.tryAcquireSync(NOW, 60_000)).toBe(true);
    expect(await repos.entitlements.tryAcquireSync(NOW + 59_999, 60_000)).toBe(false);
    expect(await repos.entitlements.tryAcquireSync(NOW + 60_000, 60_000)).toBe(true);
  });
});

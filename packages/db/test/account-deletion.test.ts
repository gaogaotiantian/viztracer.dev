import { actorKeyForUser } from "@vt/contracts";
import { seedDailyCounter, seedTrace, seedUser } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { count, DAY, db, NOW, registeredInput, repos } from "./helpers";

describe("account deletion (PLAN §13.2C)", () => {
  it("succeeds with active, expired, deleted(purged + unpurged), pending and quarantined traces; no FK errors", async () => {
    const uid = await seedUser(db, { quotaUsedBytes: 2000, quotaTraceCount: 2 });
    await db
      .prepare(
        "INSERT INTO sessions (id, user_id, token, expires_at, created_at, updated_at) VALUES ('s1', ?1, 'tok1', ?2, ?2, ?2)",
      )
      .bind(uid, NOW)
      .run();
    await db
      .prepare(
        "INSERT INTO accounts (id, user_id, provider_id, account_id, created_at, updated_at) VALUES ('a1', ?1, 'github', ?1, ?2, ?2)",
      )
      .bind(uid, NOW)
      .run();
    await seedDailyCounter(db, actorKeyForUser(uid), DAY, 3);

    const active = await seedTrace(db, { ownerId: uid, state: "active", title: "secret" });
    const expired = await seedTrace(db, { ownerId: uid, state: "active", expiresAt: NOW - 1000 });
    const deletedUnpurged = await seedTrace(db, { ownerId: uid, state: "deleted", deletedAt: NOW - 500 });
    const deletedPurged = await seedTrace(db, {
      ownerId: uid,
      state: "deleted",
      deletedAt: NOW - 500,
      r2PurgedAt: NOW - 400,
    });
    const pending = await seedTrace(db, { ownerId: uid, state: "pending" });
    const quarantined = await seedTrace(db, {
      ownerId: uid,
      state: "quarantined",
      r2Key: "quarantine/tr_keepme_0000000001.json.gz",
    });
    const stranger = await seedTrace(db, { ownerId: await seedUser(db), state: "active" });

    // RESTRICT really would block a naive delete
    await expect(db.prepare("DELETE FROM users WHERE id = ?1").bind(uid).run()).rejects.toThrow();

    const begun = await repos.users.beginAccountDeletion(uid, NOW);
    expect(begun?.toPurge.map((p) => p.id).sort()).toEqual(
      [active, expired, deletedUnpurged, pending].sort(),
    );
    expect(begun?.toPurge.some((p) => p.r2Key.startsWith("quarantine/"))).toBe(false);
    // uploads are blocked as soon as status flips
    expect(await repos.traces.reservePendingRegistered(registeredInput(uid))).toEqual({
      ok: false,
      code: "ACCOUNT_DELETING",
    });
    // a retry after a crash between steps is safe: the rows are already orphaned (owner_id NULL), so they are no
    // longer returned here — the hourly Cron purge queue (listPendingPurgeBatch) owns their R2 cleanup.
    expect((await repos.users.beginAccountDeletion(uid, NOW + 1))?.toPurge).toEqual([]);
    const queued = (await repos.traces.listPendingPurgeBatch(50)).map((q) => q.id);
    expect(queued).toEqual(expect.arrayContaining([active, expired, deletedUnpurged, pending]));

    // caller deletes R2 objects, then stamps
    expect(await repos.traces.markPurgedBatch(begun?.toPurge.map((p) => p.id) ?? [], NOW + 2)).toBe(4);
    expect(await repos.users.finalizeAccountDeletion(uid)).toBe(true);

    expect(await count("SELECT COUNT(*) AS c FROM users WHERE id = ?1", uid)).toBe(0);
    expect(await count("SELECT COUNT(*) AS c FROM user_profiles WHERE user_id = ?1", uid)).toBe(0);
    expect(await count("SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?1", uid)).toBe(0);
    expect(await count("SELECT COUNT(*) AS c FROM accounts WHERE user_id = ?1", uid)).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) AS c FROM daily_upload_counters WHERE actor_key = ?1",
        actorKeyForUser(uid),
      ),
    ).toBe(0);

    const scrubbed = await repos.traces.findById(active);
    expect(scrubbed).toMatchObject({ ownerId: null, state: "deleted", title: "[deleted]", shareToken: null });
    expect(scrubbed?.r2PurgedAt).toBe(NOW + 2);
    expect((await repos.traces.findById(deletedPurged))?.deletedAt).toBe(NOW - 500); // original timestamp kept
    expect(await repos.traces.findById(quarantined)).toMatchObject({
      ownerId: null,
      state: "quarantined",
      r2Key: "quarantine/tr_keepme_0000000001.json.gz",
    });
    expect((await repos.traces.findById(stranger))?.state).toBe("active");
  });

  it("returns null for unknown users and leaves the account blocked from re-use after status flip only", async () => {
    expect(await repos.users.beginAccountDeletion("usr_nope", NOW)).toBeNull();
    const uid = await seedUser(db);
    expect(await repos.users.setStatus(uid, "suspended", NOW)).toBe(true);
    expect(await repos.users.setStatus(uid, "suspended", NOW)).toBe(false);
    await repos.users.beginAccountDeletion(uid, NOW);
    expect(await repos.users.setStatus(uid, "active", NOW)).toBe(false); // deleting is terminal
  });
});

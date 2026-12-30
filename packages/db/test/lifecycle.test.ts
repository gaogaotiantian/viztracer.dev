import { ListTracesQuerySchema, PENDING_UPLOAD_TTL_MS, TIER_LIMITS, toTraceItem } from "@vt/contracts";
import { seedTrace, seedUser } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { createTraceRepo } from "../src/repos/traces";
import { count, DAY, db, NOW, registeredInput, repos } from "./helpers";

async function activeOwned(uid: string, over: Parameters<typeof seedTrace>[1] = {}) {
  const input = registeredInput(uid, {
    compressedBytes: 2000,
    title: "owned",
    ...(over.title ? { title: over.title } : {}),
  });
  expect((await repos.traces.reservePendingRegistered(input)).ok).toBe(true);
  const act = await repos.traces.activatePendingTrace({
    id: input.id,
    shareToken: null,
    utcDay: DAY,
    now: NOW,
  });
  if (!act.ok) throw new Error("activation failed");
  return act.trace;
}

const usage = async (uid: string) =>
  (await repos.users.getProfileWithUsage(uid, { utcDay: DAY, isAdmin: false }))?.usage;

describe("activation CAS", () => {
  it("rejects a stale reservation before cron reaps it", async () => {
    const uid = await seedUser(db);
    const input = registeredInput(uid, { now: NOW - PENDING_UPLOAD_TTL_MS - 60_000 });
    expect(await repos.traces.reservePendingRegistered(input)).toEqual({ ok: true });
    expect(
      await repos.traces.activatePendingTrace({ id: input.id, shareToken: null, utcDay: DAY, now: NOW }),
    ).toEqual({ ok: false });
    expect(await repos.traces.findById(input.id)).toMatchObject({ state: "pending" });
    expect((await repos.traces.listStalePendingBatch(NOW)).map((row) => row.id)).not.toContain(input.id);
    expect(await usage(uid)).toEqual({ usedBytes: 0, traceCount: 0, dailyUploadsUsed: 0 });
  });

  it("fails after the stale pending row was reaped, without touching counters", async () => {
    const uid = await seedUser(db);
    const input = registeredInput(uid, { now: NOW - PENDING_UPLOAD_TTL_MS - 5 * 60_000 - 1 });
    await repos.traces.reservePendingRegistered(input);
    const stale = await repos.traces.listStalePendingBatch(NOW);
    expect(stale.map((s) => s.id)).toContain(input.id);
    expect(await repos.traces.reapStalePendingBatch(stale.map((s) => s.id))).toBeGreaterThanOrEqual(1);
    expect(
      (await repos.traces.activatePendingTrace({ id: input.id, shareToken: null, utcDay: DAY, now: NOW })).ok,
    ).toBe(false);
    expect(await usage(uid)).toEqual({ usedBytes: 0, traceCount: 0, dailyUploadsUsed: 0 });
  });
});

describe("owner operations", () => {
  it("share links stop while their owner is suspended and work again afterwards", async () => {
    const uid = await seedUser(db);
    const trace = await activeOwned(uid);
    const shared = await repos.traces.updateOwned(uid, trace.id, { visibility: "unlisted_link" }, NOW);
    const open = async () => (await repos.traces.findPublicByShareToken(shared?.shareToken ?? "", NOW))?.id;
    expect(await open()).toBe(trace.id);
    const others = [await seedUser(db), null].map((ownerId, i) => ({
      ownerId,
      shareToken: `UnaffectedToken00000${i}`,
    }));
    for (const o of others) {
      await seedTrace(db, { ...o, visibility: "unlisted_link", expiresAt: NOW + 1000 });
    }
    await repos.users.setStatus(uid, "suspended", NOW);
    expect(await open()).toBeUndefined();
    for (const o of others) {
      expect(await repos.traces.findPublicByShareToken(o.shareToken, NOW)).toMatchObject(o);
    }
    await repos.users.setStatus(uid, "active", NOW);
    expect(await open()).toBe(trace.id);
    // Only an active owner serves a link: not one being deleted, one in a status this build does not know,
    // or one with no profile at all.
    for (const status of ["deleting", "frozen"]) {
      await db.prepare("UPDATE user_profiles SET status = ?2 WHERE user_id = ?1").bind(uid, status).run();
      expect(await open()).toBeUndefined();
    }
    await db.prepare("DELETE FROM user_profiles WHERE user_id = ?1").bind(uid).run();
    expect(await open()).toBeUndefined();
  });

  it("find/list/update/rotate, visibility toggles share token, extend never shortens", async () => {
    const uid = await seedUser(db);
    const other = await seedUser(db);
    const t1 = await activeOwned(uid);
    expect(await repos.traces.findOwnedById(other, t1.id, NOW)).toBeNull();
    expect(await repos.traces.rotateShareToken(uid, t1.id, NOW)).toBeNull(); // private → nothing to rotate

    const shared = await repos.traces.updateOwned(
      uid,
      t1.id,
      { visibility: "unlisted_link", title: "New", tags: ["a", "b"] },
      NOW + 1,
    );
    expect(shared).toMatchObject({ visibility: "unlisted_link", title: "New", tags: ["a", "b"] });
    expect(shared?.shareToken).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(toTraceItem(shared as NonNullable<typeof shared>, "https://app.test").shareUrl).toBe(
      `https://app.test/s/${shared?.shareToken}`,
    );
    expect((await repos.traces.findPublicByShareToken(shared?.shareToken ?? "", NOW))?.id).toBe(t1.id);

    const rotated = await repos.traces.rotateShareToken(uid, t1.id, NOW + 2);
    expect(rotated?.shareToken).not.toBe(shared?.shareToken);
    expect(await repos.traces.findPublicByShareToken(shared?.shareToken ?? "", NOW)).toBeNull(); // old link dead

    // Extension: to now + the owner's retention, never shortening; the tier and its quota are read in the statement.
    const retention = 30 * 86_400_000;
    const keptUntil = Math.max(t1.expiresAt, NOW + 3 + retention);
    expect(await repos.traces.extendExpiryOwned(uid, t1.id, { title: "Kept" }, NOW + 3)).toMatchObject({
      title: "Kept",
      expiresAt: keptUntil,
    });
    // A downgraded account may hold Pro-sized traces: 600 MiB in few traces does not stop an extension.
    const proSized = await seedTrace(db, { ownerId: uid, compressedBytes: 600 * 1024 * 1024 });
    expect(await repos.traces.extendExpiryOwned(uid, t1.id, {}, NOW + 3)).toMatchObject({
      expiresAt: keptUntil,
    });
    await db.prepare("DELETE FROM traces WHERE id = ?1").bind(proSized).run();
    // Over the storage limit (only a safety cap today, but still enforced): refused as a whole, so the title in the same call is not applied either.
    const big = await seedTrace(db, { ownerId: uid, compressedBytes: TIER_LIMITS.free.maxTotalBytes ?? 0 });
    expect(await repos.traces.extendExpiryOwned(uid, t1.id, { title: "Lost" }, NOW + 4 + retention / 2)).toBe(
      "quota_exceeded",
    );
    expect(await repos.traces.findById(t1.id)).toMatchObject({
      title: "Kept",
      expiresAt: keptUntil,
    });
    await db.prepare("DELETE FROM traces WHERE id = ?1").bind(big).run();
    expect(await repos.traces.extendExpiryOwned(other, t1.id, {}, NOW)).toBeNull();
    // A visibility this build does not know is "no such trace", not a quota error, and stays untouched.
    await db.prepare("UPDATE traces SET visibility = 'team' WHERE id = ?1").bind(t1.id).run();
    expect(await repos.traces.extendExpiryOwned(uid, t1.id, { title: "Lost" }, NOW + 5)).toBeNull();
    await db.prepare("UPDATE traces SET visibility = 'unlisted_link' WHERE id = ?1").bind(t1.id).run();
    expect(await repos.traces.findById(t1.id)).toMatchObject({ title: "Kept" });

    const priv = await repos.traces.updateOwned(uid, t1.id, { visibility: "private" }, NOW + 5);
    expect(priv?.shareToken).toBeNull();
    expect(await repos.traces.updateOwned(other, t1.id, { title: "x" }, NOW)).toBeNull();
  });

  it("lists with search, tag, visibility filters and keyset pagination", async () => {
    const uid = await seedUser(db);
    const other = await seedUser(db);
    for (let i = 0; i < 5; i++) {
      await seedTrace(db, {
        ownerId: uid,
        title: i === 2 ? "needle 100%" : `plain ${i}`,
        tags: i % 2 ? ["odd"] : ["even"],
        visibility: i === 4 ? "unlisted_link" : "private",
        createdAt: NOW - 1000 * (10 - i),
        compressedBytes: 100 * (i + 1),
        expiresAt: NOW + 1000,
      });
    }
    await seedTrace(db, { ownerId: uid, title: "expired", expiresAt: NOW - 1 });
    const q = (o: Record<string, unknown>) => ListTracesQuerySchema.parse(o);
    const all: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const r = await repos.traces.listByOwner(uid, q({ limit: 2, ...(cursor ? { cursor } : {}) }), NOW);
      all.push(...r.items.map((i) => i.title));
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    expect(all).toEqual(["plain 4", "plain 3", "needle 100%", "plain 1", "plain 0"]);
    expect((await repos.traces.listByOwner(uid, q({ q: "100%" }), NOW)).items.map((i) => i.title)).toEqual([
      "needle 100%",
    ]);
    // D1 rejects LIKE patterns over 50 bytes, but the API accepts 100-character searches.
    const long = `100%_${"é中".repeat(45)}`;
    await seedTrace(db, { ownerId: other, title: `Long ${long}`, expiresAt: NOW + 1000 });
    await seedTrace(db, { ownerId: other, description: `Long ${long}`, expiresAt: NOW + 1000 });
    await seedTrace(db, { ownerId: other, title: `Long 100xx${long.slice(5)}`, expiresAt: NOW + 1000 });
    expect((await repos.traces.listByOwner(other, q({ q: `lONG ${long}` }), NOW)).items).toHaveLength(2);
    // Only ASCII letters ignore case.
    expect((await repos.traces.listByOwner(other, q({ q: "É中" }), NOW)).items).toHaveLength(0);
    expect((await repos.traces.listByOwner(uid, q({ tag: "odd" }), NOW)).items).toHaveLength(2);
    expect((await repos.traces.listByOwner(uid, q({ visibility: "unlisted_link" }), NOW)).items).toHaveLength(
      1,
    );
    expect(
      (await repos.traces.listByOwner(uid, q({ sort: "size_desc", limit: 1 }), NOW)).items[0]
        ?.compressedBytes,
    ).toBe(500);
    expect(
      (await repos.traces.listByOwner(uid, q({ sort: "created_asc", limit: 1 }), NOW)).items[0]?.title,
    ).toBe("plain 0");
    await expect(repos.traces.listByOwner(uid, q({ cursor: "!!" }), NOW)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  it("soft delete scrubs metadata, decrements quota once, and is idempotent", async () => {
    const uid = await seedUser(db);
    const t = await activeOwned(uid);
    const t2 = await activeOwned(uid);
    expect(await usage(uid)).toMatchObject({ usedBytes: 4000, traceCount: 2 });
    const del = await repos.traces.softDeleteTrace({ id: t.id, now: NOW + 10 });
    expect(del).toMatchObject({ r2Key: t.r2Key, ownerId: uid, previousState: "active" });
    expect(await repos.traces.softDeleteTrace({ id: t.id, now: NOW + 11 })).toBeNull();
    expect(await usage(uid)).toMatchObject({ usedBytes: 2000, traceCount: 1 });
    expect(await repos.traces.findById(t.id)).toMatchObject({
      state: "deleted",
      title: "[deleted]",
      description: "",
      tags: [],
      summary: {},
      shareToken: null,
      deletedAt: NOW + 10,
      r2PurgedAt: null,
    });
    expect(await repos.traces.markPurgedBatch([t.id, t2.id], NOW + 20)).toBe(1); // t2 is still active
    expect((await repos.traces.findById(t.id))?.r2PurgedAt).toBe(NOW + 20);
  });
});

describe("quarantine & restore (PLAN §13.2B)", () => {
  it("anonymous: quarantined with new key, token dropped, restore refused", async () => {
    const id = await seedTrace(db, { state: "active" });
    const rec = await repos.traces.findById(id);
    const q = await repos.traces.quarantineTrace({
      id,
      newR2Key: `quarantine/${id}.json.gz`,
      reason: "dmca",
      now: NOW,
    });
    expect(q).toMatchObject({ ok: true, oldR2Key: rec?.r2Key });
    const after = await repos.traces.findById(id);
    expect(after).toMatchObject({
      state: "quarantined",
      r2Key: `quarantine/${id}.json.gz`,
      shareToken: null,
      quarantineReason: "dmca",
    });
    expect(await repos.traces.findPublicByShareToken(rec?.shareToken ?? "x", NOW)).toBeNull();
    expect(
      await repos.traces.quarantineTrace({ id, newR2Key: "quarantine/x", reason: "r", now: NOW }),
    ).toEqual({ ok: false, reason: "not_active" });
    expect(await repos.traces.restoreQuarantinedTrace({ id, newR2Key: "traces/x", now: NOW })).toEqual({
      ok: false,
      reason: "no_owner",
    });
  });

  it("owned: quota released on quarantine, restored private with quota back; takedown deletes quarantined", async () => {
    const uid = await seedUser(db);
    const t = await activeOwned(uid);
    await repos.traces.updateOwned(uid, t.id, { visibility: "unlisted_link" }, NOW);
    expect(
      await repos.traces.quarantineTrace({ id: t.id, newR2Key: t.r2Key, reason: "x", now: NOW }),
    ).toMatchObject({ ok: true });
    expect(await usage(uid)).toMatchObject({ usedBytes: 0, traceCount: 0 });
    const restored = await repos.traces.restoreQuarantinedTrace({
      id: t.id,
      newR2Key: t.r2Key,
      now: NOW + 1,
    });
    expect(restored.ok && restored.trace).toMatchObject({
      state: "active",
      visibility: "private",
      shareToken: null,
      expiresAt: NOW + 1 + 30 * 86_400_000, // decided in SQL from the owner's tier (Free retention)
      quarantinedAt: null,
    });
    expect(await usage(uid)).toMatchObject({ usedBytes: 2000, traceCount: 1 });

    await repos.traces.quarantineTrace({ id: t.id, newR2Key: t.r2Key, reason: "again", now: NOW });
    expect(await repos.traces.softDeleteTrace({ id: t.id, now: NOW })).toBeNull(); // user delete can't touch quarantined
    const take = await repos.traces.softDeleteTrace({ id: t.id, now: NOW + 5, includeQuarantined: true });
    expect(take).toMatchObject({ previousState: "quarantined", sha256: t.sha256 });
    expect(await usage(uid)).toMatchObject({ usedBytes: 0, traceCount: 0 }); // not double-decremented
  });

  it.each(["detach", "suspend"] as const)(
    "restore CAS rejects an owner %s between the read and update",
    async (change) => {
      const uid = await seedUser(db);
      const t = await activeOwned(uid);
      await repos.traces.quarantineTrace({ id: t.id, newR2Key: t.r2Key, reason: "x", now: NOW });
      const interceptedDb = new Proxy(db, {
        get(target, prop) {
          if (prop === "batch")
            return async (statements: D1PreparedStatement[]) => {
              if (change === "detach")
                await db.prepare("UPDATE traces SET owner_id = NULL WHERE id = ?").bind(t.id).run();
              else
                await db
                  .prepare("UPDATE user_profiles SET status = 'suspended' WHERE user_id = ?")
                  .bind(uid)
                  .run();
              return db.batch(statements);
            };
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const traceRepo = createTraceRepo(interceptedDb);
      expect(
        await traceRepo.restoreQuarantinedTrace({
          id: t.id,
          newR2Key: "traces/new",
          now: NOW,
        }),
      ).toEqual({ ok: false, reason: "not_quarantined" });
      expect(await repos.traces.findById(t.id)).toMatchObject({ state: "quarantined", r2Key: t.r2Key });
      expect(await usage(uid)).toMatchObject({ usedBytes: 0, traceCount: 0 });
    },
  );

  it("restore refuses owners that are suspended", async () => {
    const uid = await seedUser(db);
    const t = await activeOwned(uid);
    await repos.traces.quarantineTrace({ id: t.id, newR2Key: t.r2Key, reason: "x", now: NOW });
    expect(await repos.users.setStatus(uid, "suspended", NOW)).toBe(true);
    expect(
      await repos.traces.restoreQuarantinedTrace({
        id: t.id,
        newR2Key: t.r2Key,
        now: NOW,
      }),
    ).toEqual({ ok: false, reason: "owner_unavailable" });
    expect(
      await count("SELECT COUNT(*) AS c FROM traces WHERE id = ?1 AND state = 'quarantined'", t.id),
    ).toBe(1);
  });
});

import { actorKeyForIp, actorKeyForUser } from "@vt/contracts";
import { seedDailyCounter, seedTrace, seedUser } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { anonymousInput, count, DAY, db, NOW, registeredInput, repos, withLimits } from "./helpers";

describe("registered reservation (PLAN §13.2A)", () => {
  it("happy path: pending row, then CAS activation bumps daily counter and quota atomically", async () => {
    const uid = await seedUser(db);
    const input = registeredInput(uid, { compressedBytes: 4096 });
    expect(await repos.traces.reservePendingRegistered(input)).toEqual({ ok: true });

    const pending = await repos.traces.findById(input.id);
    expect(pending).toMatchObject({
      state: "pending",
      ownerId: uid,
      shareToken: null,
      compressedBytes: 4096,
    });
    // not visible to owners until active
    expect(await repos.traces.findOwnedById(uid, input.id, NOW)).toBeNull();

    const act = await repos.traces.activatePendingTrace({
      id: input.id,
      shareToken: null,
      utcDay: DAY,
      now: NOW + 5,
    });
    expect(act.ok && act.trace.state).toBe("active");
    const counter = await db
      .prepare("SELECT count AS c FROM daily_upload_counters WHERE actor_key = ?1 AND utc_day = ?2")
      .bind(actorKeyForUser(uid), DAY)
      .first<{ c: number }>();
    expect(counter?.c).toBe(1);
    const profile = await repos.users.getProfileWithUsage(uid, { utcDay: DAY, isAdmin: false });
    expect(profile?.usage).toEqual({ usedBytes: 4096, traceCount: 1, dailyUploadsUsed: 1 });

    // second activation is a no-op and must not double count
    expect(
      (await repos.traces.activatePendingTrace({ id: input.id, shareToken: null, utcDay: DAY, now: NOW })).ok,
    ).toBe(false);
    expect(
      (await repos.users.getProfileWithUsage(uid, { utcDay: DAY, isAdmin: false }))?.usage.traceCount,
    ).toBe(1);
    expect(
      await count("SELECT count AS c FROM daily_upload_counters WHERE actor_key = ?1", actorKeyForUser(uid)),
    ).toBe(1);
  });

  it("diagnoses suspended / deleting / quota / rate-limit and inserts ZERO rows each time", async () => {
    const suspended = await seedUser(db, { status: "suspended" });
    const deleting = await seedUser(db, { status: "deleting" });
    const full = await seedUser(db);
    for (let i = 0; i < 3; i++)
      await seedTrace(db, { ownerId: full, state: i === 0 ? "pending" : "active", compressedBytes: 100 });
    const rate = await seedUser(db);
    await seedDailyCounter(db, actorKeyForUser(rate), DAY, 15);
    const bytes = await seedUser(db);
    await seedTrace(db, { ownerId: bytes, compressedBytes: 900 });

    const cases = [
      [suspended, registeredInput(suspended), { ok: false, code: "ACCOUNT_SUSPENDED" }],
      [deleting, registeredInput(deleting), { ok: false, code: "ACCOUNT_DELETING" }],
      [
        full,
        registeredInput(full, { limits: withLimits({ maxStoredTraces: 3, maxTotalBytes: 300 }) }),
        { ok: false, code: "QUOTA_EXCEEDED", limit: "traces", used: 3, max: 3 },
      ],
      [
        bytes,
        registeredInput(bytes, { compressedBytes: 200, limits: withLimits({ maxTotalBytes: 1000 }) }),
        { ok: false, code: "QUOTA_EXCEEDED", limit: "storage", used: 900, max: 1000 },
      ],
      [rate, registeredInput(rate), { ok: false, code: "RATE_LIMITED" }],
    ] as const;
    for (const [uid, input, result] of cases) {
      const before = await count("SELECT COUNT(*) AS c FROM traces WHERE owner_id = ?1", uid);
      expect(await repos.traces.reservePendingRegistered(input)).toEqual(result);
      expect(await count("SELECT COUNT(*) AS c FROM traces WHERE owner_id = ?1", uid)).toBe(before);
      expect(await repos.traces.findById(input.id)).toBeNull();
    }
    // a user without any profile row is treated as gone
    const ghost = await seedUser(db, { withProfile: false });
    expect(await repos.traces.reservePendingRegistered(registeredInput(ghost))).toEqual({
      ok: false,
      code: "ACCOUNT_DELETING",
    });
  });

  it("two parallel reservations racing the last quota slot → exactly one wins", async () => {
    const uid = await seedUser(db);
    for (let i = 0; i < 24; i++) await seedTrace(db, { ownerId: uid, compressedBytes: 10 });
    const results = await Promise.all([
      repos.traces.reservePendingRegistered(registeredInput(uid)),
      repos.traces.reservePendingRegistered(registeredInput(uid)),
      repos.traces.reservePendingRegistered(registeredInput(uid)),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.code === "QUOTA_EXCEEDED")).toHaveLength(2);
    expect(await count("SELECT COUNT(*) AS c FROM traces WHERE owner_id = ?1", uid)).toBe(25);
  });

  it("pending rows count toward the daily cap together with the counter", async () => {
    const uid = await seedUser(db);
    const limits = withLimits({ maxUploadsPerDay: 2 });
    await seedDailyCounter(db, actorKeyForUser(uid), DAY, 1);
    const [a, b] = await Promise.all([
      repos.traces.reservePendingRegistered(registeredInput(uid, { limits })),
      repos.traces.reservePendingRegistered(registeredInput(uid, { limits })),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
  });
});

describe("anonymous reservation", () => {
  it("happy path, token on activation, and daily cap racing → exactly one succeeds", async () => {
    const ip = "203.0.113.7/32";
    const first = anonymousInput(ip);
    expect(await repos.traces.reservePendingAnonymous(first)).toEqual({ ok: true });
    expect(await repos.traces.findById(first.id)).toMatchObject({
      ownerId: null,
      anonDeleteHash: "deadbeef",
      state: "pending",
    });
    const act = await repos.traces.activatePendingTrace({
      id: first.id,
      shareToken: "TOKEN_ABCDEFGHIJKLMN",
      utcDay: DAY,
      now: NOW,
    });
    expect(act.ok && act.trace.shareToken).toBe("TOKEN_ABCDEFGHIJKLMN");
    expect(await repos.traces.findPublicByShareToken("TOKEN_ABCDEFGHIJKLMN", NOW)).toMatchObject({
      id: first.id,
    });

    // cap is 3/day: 1 used (counter) → 2 left; race 4 requests
    const results = await Promise.all(
      Array.from({ length: 4 }, () => repos.traces.reservePendingAnonymous(anonymousInput(ip))),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(results.filter((r) => !r.ok && r.code === "RATE_LIMITED")).toHaveLength(2);
    expect(await count("SELECT COUNT(*) AS c FROM traces WHERE actor_key = ?1", actorKeyForIp(ip))).toBe(3);
  });

  it("failPendingTrace removes only pending rows", async () => {
    const input = anonymousInput("198.51.100.1/32");
    await repos.traces.reservePendingAnonymous(input);
    expect(await repos.traces.failPendingTrace(input.id)).toBe(true);
    expect(await repos.traces.failPendingTrace(input.id)).toBe(false);
    const active = await seedTrace(db, { state: "active" });
    expect(await repos.traces.failPendingTrace(active)).toBe(false);
  });
});

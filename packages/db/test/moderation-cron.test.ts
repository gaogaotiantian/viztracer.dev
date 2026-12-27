import {
  DAY_MS,
  DELETED_METADATA_RETENTION_MS,
  PENDING_UPLOAD_TTL_MS,
  SYSTEM_CONFIG_KEYS,
  utcDay,
  utcHour,
} from "@vt/contracts";
import { seedDailyCounter, seedTrace, seedUser } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { count, DAY, db, NOW, registeredInput, repos } from "./helpers";

describe("moderation", () => {
  it("hourly report cap is atomic: cap+race → exactly `cap` reports, other hour/ip unaffected", async () => {
    const traceId = await seedTrace(db, { state: "active" });
    const hour = utcHour(NOW);
    const mk = (ip: string, h = hour) => ({
      traceId,
      reporterIpHash: ip,
      reason: "spam" as const,
      details: "d",
      utcHour: h,
      maxPerHour: 5,
      now: NOW,
    });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => repos.moderation.createReportIfUnderHourlyCap(mk("iphash1"))),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(await count("SELECT COUNT(*) AS c FROM abuse_reports WHERE reporter_ip_hash = 'iphash1'")).toBe(5);
    expect(
      await count("SELECT count AS c FROM hourly_report_counters WHERE ip_prefix_hash = 'iphash1'"),
    ).toBe(5);
    expect((await repos.moderation.createReportIfUnderHourlyCap(mk("iphash1"))).ok).toBe(false);
    expect((await repos.moderation.createReportIfUnderHourlyCap(mk("iphash2"))).ok).toBe(true);
    expect((await repos.moderation.createReportIfUnderHourlyCap(mk("iphash1", "2099-01-01T00"))).ok).toBe(
      true,
    );
  });

  it("reports list with trace join, resolve, blocklist, audit log, system config", async () => {
    const uid = await seedUser(db);
    const traceId = await seedTrace(db, { ownerId: uid, state: "active", sha256: "ab".repeat(32) });
    const r1 = await repos.moderation.createReportIfUnderHourlyCap({
      traceId,
      reporterIpHash: "h",
      reason: "malware",
      details: "bad",
      utcHour: utcHour(NOW),
      maxPerHour: 9,
      now: NOW,
    });
    const r2 = await repos.moderation.createReportIfUnderHourlyCap({
      traceId: "tr_gone_0000000000",
      reporterIpHash: "h",
      reason: "other",
      details: "",
      utcHour: utcHour(NOW),
      maxPerHour: 9,
      now: NOW + 1,
    });
    if (!r1.ok || !r2.ok) throw new Error("reports not created");
    const open = await repos.moderation.listReports({ status: "open", limit: 50 });
    expect(open.find((r) => r.id === r1.reportId)).toMatchObject({
      traceState: "active",
      traceSha256: "ab".repeat(32),
      traceOwnerId: uid,
      reason: "malware",
      status: "open",
    });
    expect(open.find((r) => r.id === r2.reportId)).toMatchObject({
      traceState: null,
      traceSha256: null,
      traceOwnerId: null,
    });
    expect(open[0]?.id).toBe(r2.reportId); // newest first

    expect(
      await repos.moderation.resolveReport({
        id: r2.reportId,
        status: "dismissed",
        resolvedBy: "admin",
        now: NOW,
      }),
    ).toBe(true);
    expect(
      await repos.moderation.resolveReport({
        id: r2.reportId,
        status: "dismissed",
        resolvedBy: "admin",
        now: NOW,
      }),
    ).toBe(false);
    expect(
      await repos.moderation.resolveReportsForTrace({
        traceId,
        status: "taken_down",
        resolvedBy: "admin",
        now: NOW,
      }),
    ).toBe(1);
    expect(
      (await repos.moderation.listReports({ status: "taken_down", limit: 5 })).map((r) => r.id),
    ).toContain(r1.reportId);

    expect(await repos.moderation.isHashBlocked("ab".repeat(32))).toBe(false);
    await repos.moderation.blockHash({
      sha256: "ab".repeat(32),
      reason: "dmca",
      reportedTraceId: traceId,
      blockedBy: "admin",
      now: NOW,
    });
    await repos.moderation.blockHash({
      sha256: "ab".repeat(32),
      reason: "again",
      reportedTraceId: traceId,
      blockedBy: "admin",
      now: NOW,
    });
    expect(await repos.moderation.isHashBlocked("ab".repeat(32))).toBe(true);

    const a = await repos.moderation.appendAuditLog({
      adminId: "admin",
      action: "takedown",
      targetId: traceId,
      reason: "x",
      now: NOW,
    });
    expect(a.id).toMatch(/^aud_/);
    expect((await repos.moderation.listAuditLog(5))[0]).toMatchObject({
      action: "takedown",
      targetId: traceId,
    });

    expect(await repos.moderation.getSystemConfig(SYSTEM_CONFIG_KEYS.guardrail)).toBeNull();
    await repos.moderation.setSystemConfig(SYSTEM_CONFIG_KEYS.guardrail, { mode: "auto" }, NOW);
    await repos.moderation.setSystemConfig(
      SYSTEM_CONFIG_KEYS.guardrail,
      { mode: "force_on", maxStorageGb: 1 },
      NOW + 1,
    );
    expect(await repos.moderation.getSystemConfig(SYSTEM_CONFIG_KEYS.guardrail)).toEqual({
      value: { mode: "force_on", maxStorageGb: 1 },
      updatedAt: NOW + 1,
    });
  });
});

describe("admin rollups and global usage", () => {
  it("counts users, traces by state, storage split and top users", async () => {
    const a = await seedUser(db, { quotaUsedBytes: 123_456_789, quotaTraceCount: 1, createdAt: NOW - 1000 });
    const susp = await seedUser(db, {
      status: "suspended",
      quotaUsedBytes: 456,
      quotaTraceCount: 2,
      createdAt: NOW - 1000,
    });
    await seedTrace(db, { ownerId: a, state: "active", compressedBytes: 7000 });
    await seedTrace(db, { state: "pending", compressedBytes: 300 });
    await seedTrace(db, { state: "quarantined", compressedBytes: 50 });
    await seedTrace(db, { state: "deleted", r2PurgedAt: null });
    const r = await repos.users.getAdminOverviewRollups(NOW);
    expect(r.users.total).toBeGreaterThanOrEqual(1);
    expect(r.users.new24h).toBeGreaterThanOrEqual(1);
    expect(r.traces.active).toBeGreaterThanOrEqual(1);
    expect(r.traces.pending).toBeGreaterThanOrEqual(1);
    expect(r.traces.pendingPurge).toBeGreaterThanOrEqual(1);
    expect(r.storage.totalBytes).toBe(r.storage.anonBytes + r.storage.registeredBytes);
    expect(r.storage.registeredBytes).toBeGreaterThanOrEqual(7000);
    expect(r.topUsers[0]).toMatchObject({
      userId: a,
      usedBytes: 123_456_789,
      traceCount: 1,
      status: "active",
    });
    expect(r.topUsers.find((u) => u.userId === susp)).toMatchObject({ status: "suspended" });
    const g = await repos.traces.getGlobalUsage(DAY);
    expect(g.storageBytes).toBe(r.storage.totalBytes);
  });
});

describe("cron batch methods (PLAN §13.2D)", () => {
  it("reaps stale pending, expires overdue (+quota), purge queue, hard-deletes old metadata, prunes counters", async () => {
    const uid = await seedUser(db, { quotaUsedBytes: 3000, quotaTraceCount: 3 });
    const stale = await seedTrace(db, {
      state: "pending",
      createdAt: NOW - PENDING_UPLOAD_TTL_MS - 5 * 60_000 - 1,
    });
    const fresh = await seedTrace(db, { state: "pending", createdAt: NOW - 1000 });
    const overdueOwned = await seedTrace(db, {
      ownerId: uid,
      state: "active",
      expiresAt: NOW - 10,
      compressedBytes: 1000,
    });
    const overdueAnon = await seedTrace(db, { state: "active", expiresAt: NOW - 20 });
    const live = await seedTrace(db, {
      ownerId: uid,
      state: "active",
      expiresAt: NOW + 10_000,
      compressedBytes: 2000,
    });

    const staleList = await repos.traces.listStalePendingBatch(NOW, 50);
    expect(staleList.map((s) => s.id)).toContain(stale);
    expect(staleList.map((s) => s.id)).not.toContain(fresh);
    expect(await repos.traces.reapStalePendingBatch(staleList.map((s) => s.id))).toBe(staleList.length);
    expect(await repos.traces.findById(stale)).toBeNull();
    expect(await repos.traces.findById(fresh)).not.toBeNull();

    const expired = await repos.traces.expireOverdueBatch(NOW, 50);
    expect(expired.map((e) => e.id).sort()).toEqual([overdueAnon, overdueOwned].sort());
    expect(expired.find((e) => e.id === overdueOwned)).toMatchObject({
      ownerId: uid,
      r2Key: `traces/${overdueOwned}.json.gz`,
    });
    expect(
      (await repos.users.getProfileWithUsage(uid, { utcDay: DAY, isAdmin: false }))?.usage,
    ).toMatchObject({ usedBytes: 2000, traceCount: 2 });
    expect(await repos.traces.expireOverdueBatch(NOW, 50)).toEqual([]);
    expect((await repos.traces.findById(live))?.state).toBe("active");

    // purge queue: keyset pagination in deleted_at order
    const queue1 = await repos.traces.listPendingPurgeBatch(1);
    expect(queue1).toHaveLength(1);
    const first = queue1[0];
    if (!first) throw new Error("empty queue");
    const queue2 = await repos.traces.listPendingPurgeBatch(50, { deletedAt: first.deletedAt, id: first.id });
    expect(queue2.map((q) => q.id)).not.toContain(first.id);
    const all = await repos.traces.listPendingPurgeBatch(50);
    expect(all.map((a) => a.id)).toEqual(expect.arrayContaining([overdueOwned, overdueAnon]));
    await repos.traces.markPurgedBatch(
      all.map((a) => a.id),
      NOW,
    );
    expect(await repos.traces.listPendingPurgeBatch(50)).toEqual([]);

    // hard delete only after the 30-day grace
    expect(await repos.traces.purgeOldDeletedMetadata(NOW, 50)).toBe(0);
    expect(
      await repos.traces.purgeOldDeletedMetadata(NOW + DELETED_METADATA_RETENTION_MS + 1, 50),
    ).toBeGreaterThanOrEqual(2);
    expect(await repos.traces.findById(overdueOwned)).toBeNull();
    expect((await repos.traces.findById(live))?.state).toBe("active");

    // counters
    await seedDailyCounter(db, "u:old", utcDay(NOW - 8 * DAY_MS), 2);
    await seedDailyCounter(db, "u:recent", utcDay(NOW - 2 * DAY_MS), 2);
    await db
      .prepare("INSERT INTO hourly_report_counters VALUES ('h1', ?1, 1), ('h2', ?2, 1)")
      .bind(utcHour(NOW - 49 * 3600_000), utcHour(NOW - 3600_000))
      .run();
    const pruned = await repos.traces.pruneCounters(NOW);
    expect(pruned.daily).toBeGreaterThanOrEqual(1);
    expect(pruned.hourly).toBe(1);
    expect(await count("SELECT COUNT(*) AS c FROM daily_upload_counters WHERE actor_key = 'u:recent'")).toBe(
      1,
    );
    expect(await count("SELECT COUNT(*) AS c FROM hourly_report_counters WHERE ip_prefix_hash = 'h2'")).toBe(
      1,
    );
  });

  it("report-only helpers: quota drift and known R2 keys", async () => {
    const uid = await seedUser(db, { quotaUsedBytes: 1, quotaTraceCount: 9 });
    const t = await seedTrace(db, { ownerId: uid, compressedBytes: 500 });
    const drift = await repos.traces.findQuotaDrift();
    expect(drift.find((d) => d.userId === uid)).toEqual({
      userId: uid,
      cachedBytes: 1,
      actualBytes: 500,
      cachedCount: 9,
      actualCount: 1,
    });
    const rec = await repos.traces.findById(t);
    const known = await repos.traces.findKnownR2Keys([rec?.r2Key ?? "", "anon/tr_unknown_000000000.json.gz"]);
    expect([...known]).toEqual([rec?.r2Key]);
    expect((await repos.traces.findKnownR2Keys([])).size).toBe(0);
    // sanity: reservation helper in this file is the same used by other suites
    expect(registeredInput(uid).limits.maxStoredTraces).toBe(25);
  });
});

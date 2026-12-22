import { env } from "cloudflare:workers";
import { DAY_MS, PENDING_UPLOAD_TTL_MS, SYSTEM_CONFIG_KEYS } from "@vt/contracts";
import { createRepos } from "@vt/db";
import { createRecordingSink, seedTrace, seedUser } from "@vt/test-fixtures";
import { beforeEach, describe, expect, it } from "vitest";
import { runReconcile } from "../../src/jobs/cron-reconcile";
import { r2Keys, resetStorage } from "./helpers";

const MIN = 60_000;
// Real "now" + 1h so freshly written R2 objects (real upload time) count as older than the pending TTL.
const NOW = Date.now() + 60 * MIN;

function services() {
  const repos = createRepos(env.DB);
  const obs = createRecordingSink();
  return { traces: repos.traces, moderation: repos.moderation, obs, now: () => NOW };
}

async function put(key: string): Promise<void> {
  await env.TRACE_BUCKET.put(key, "x");
}

async function stateOf(id: string): Promise<{ state: string; r2_purged_at: number | null } | null> {
  return env.DB.prepare("SELECT state, r2_purged_at FROM traces WHERE id=?").bind(id).first();
}

beforeEach(resetStorage);

describe("runReconcile", () => {
  it("reaps stale pending uploads (row + R2 object) but keeps fresh ones", async () => {
    const stale = await seedTrace(env.DB, {
      state: "pending",
      createdAt: NOW - PENDING_UPLOAD_TTL_MS - 6 * MIN,
    });
    const fresh = await seedTrace(env.DB, { state: "pending", createdAt: NOW - 5 * MIN });
    await put(`anon/${stale}.json.gz`);
    await put(`anon/${fresh}.json.gz`);
    const report = await runReconcile(env, services());
    expect(report.reapedPending).toBe(1);
    expect(await stateOf(stale)).toBeNull();
    expect(await stateOf(fresh)).toMatchObject({ state: "pending" });
    expect(await r2Keys()).toEqual([`anon/${fresh}.json.gz`]);
  });

  it("expires overdue active traces, decrementing quota and purging R2", async () => {
    const uid = await seedUser(env.DB, { quotaTraceCount: 1, quotaUsedBytes: 1000 });
    const overdue = await seedTrace(env.DB, { ownerId: uid, expiresAt: NOW - MIN });
    const alive = await seedTrace(env.DB, { ownerId: uid, expiresAt: NOW + DAY_MS });
    await put(`traces/${overdue}.json.gz`);
    await put(`traces/${alive}.json.gz`);
    const report = await runReconcile(env, services());
    expect(report.expired).toBe(1);
    expect(await stateOf(overdue)).toMatchObject({ state: "deleted" });
    expect((await stateOf(overdue))?.r2_purged_at).not.toBeNull();
    expect(await stateOf(alive)).toMatchObject({ state: "active" });
    expect(await r2Keys()).toEqual([`traces/${alive}.json.gz`]);
  });

  it("retries pending purges and hard-deletes metadata older than 30 days", async () => {
    const unpurged = await seedTrace(env.DB, { state: "deleted", deletedAt: NOW - DAY_MS, ownerId: null });
    const old = await seedTrace(env.DB, {
      state: "deleted",
      deletedAt: NOW - 40 * DAY_MS,
      r2PurgedAt: NOW - 31 * DAY_MS,
    });
    const recent = await seedTrace(env.DB, {
      state: "deleted",
      deletedAt: NOW - 5 * DAY_MS,
      r2PurgedAt: NOW - 4 * DAY_MS,
    });
    await put(`anon/${unpurged}.json.gz`);
    const report = await runReconcile(env, services());
    expect(report.purged).toBe(1);
    expect(report.hardDeleted).toBe(1);
    expect((await stateOf(unpurged))?.r2_purged_at).not.toBeNull();
    expect(await stateOf(old)).toBeNull();
    expect(await stateOf(recent)).not.toBeNull();
    expect(await r2Keys()).toEqual([]);
  });

  it("reports unknown R2 keys without deleting them and writes last_reconcile", async () => {
    const known = await seedTrace(env.DB);
    await put(`anon/${known}.json.gz`);
    await put("anon/tr_ORPHANORPHANORPHAN.json.gz");
    await put("quarantine/tr_ORPHANQUARANTINE00.json.gz");
    const svc = services();
    const report = await runReconcile(env, svc);
    expect(report.orphans.scanned).toBe(3);
    expect(report.orphans.unknown).toBe(2);
    expect(report.orphans.sample.sort()).toEqual([
      "anon/tr_ORPHANORPHANORPHAN.json.gz",
      "quarantine/tr_ORPHANQUARANTINE00.json.gz",
    ]);
    expect(report.anomalies).toBe(true);
    expect(await r2Keys()).toHaveLength(3); // NEVER deleted
    const saved = await svc.moderation.getSystemConfig(SYSTEM_CONFIG_KEYS.lastReconcile);
    expect(saved?.value).toMatchObject({ orphans: { unknown: 2 }, reapedPending: 0 });
  });

  it("bounds listed keys across prefixes, including young objects", async () => {
    await put("anon/young-1");
    await put("anon/young-2");
    await put("traces/young-3");
    const calls: { prefix?: string; limit?: number }[] = [];
    const underlying = env.TRACE_BUCKET;
    const wrapped = new Proxy(underlying, {
      get(target, prop) {
        if (prop === "list")
          return async (options: R2ListOptions) => {
            calls.push(options);
            return underlying.list(options);
          };
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const report = await runReconcile(
      { ...env, TRACE_BUCKET: wrapped },
      { ...services(), now: () => Date.now() },
      { maxOrphanScanKeys: 1 },
    );
    expect(report.orphans).toMatchObject({ scanned: 1, unknown: 0, truncated: true });
    expect(calls).toEqual([{ prefix: "anon/", limit: 1 }]);
  });

  it("shares the remaining key budget across terminal prefix pages", async () => {
    await put("anon/a");
    await put("traces/b");
    await put("traces/c");
    const calls: { prefix?: string; limit?: number }[] = [];
    const underlying = env.TRACE_BUCKET;
    const wrapped = new Proxy(underlying, {
      get(target, prop) {
        if (prop === "list")
          return async (options: R2ListOptions) => {
            calls.push(options);
            return underlying.list(options);
          };
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const report = await runReconcile({ ...env, TRACE_BUCKET: wrapped }, services(), {
      maxOrphanScanKeys: 2,
    });
    expect(report.orphans).toMatchObject({ scanned: 2, unknown: 2, truncated: true });
    expect(calls).toEqual([
      { prefix: "anon/", limit: 2 },
      { prefix: "traces/", limit: 1 },
    ]);
  });

  it("posts a short alert to ALERT_WEBHOOK_URL only when anomalies exist", async () => {
    const calls: { url: string; body: string }[] = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: String(init?.body) });
      return new Response("ok");
    }) as unknown as typeof fetch;
    const e = { ...env, ALERT_WEBHOOK_URL: "https://alerts.example.test/hook" };
    await runReconcile(e, services(), { fetch: fakeFetch });
    expect(calls).toHaveLength(0);
    await put("anon/tr_ORPHANORPHANORPHAN.json.gz");
    await runReconcile(e, services(), { fetch: fakeFetch });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toContain("orphans=1");
  });
});

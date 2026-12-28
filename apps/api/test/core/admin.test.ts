import { env } from "cloudflare:workers";
import {
  type AdminOverviewResponse,
  AdminOverviewResponseSchema,
  type AdminReportsResponse,
  utcHour,
} from "@vt/contracts";
import { createRepos } from "@vt/db";
import { createGuardrailService } from "@vt/observability";
import { seedTrace, seedUser } from "@vt/test-fixtures";
import { beforeAll, describe, expect, it } from "vitest";
import { ADMIN_ID, as, bucket, db, exists, jsonInit, makeCoreApp, put, rows, traceId } from "./support";

const P = "D";
const OWNER = "user_owner_d";
const err = async (res: Response): Promise<string> =>
  ((await res.json()) as { error: { code: string } }).error.code;

const repos = createRepos(env.DB);
const t = makeCoreApp();
const withGuardrail = makeCoreApp({
  guardrail: createGuardrailService({
    traces: repos.traces,
    moderation: repos.moderation,
    env: { GUARDRAIL_MAX_STORAGE_GB: "100", GUARDRAIL_MAX_DAILY_UPLOADS: "2000" },
    now: t.clock,
  }),
});
const audit = (action: string, target: string) =>
  rows<{ admin_id: string; reason: string }>(
    "SELECT admin_id, reason FROM moderation_audit_log WHERE action = ? AND target_id = ?",
    action,
    target,
  );
const post = (path: string, body: unknown = {}, who = ADMIN_ID) =>
  t.request(path, jsonInit("POST", body, who));

beforeAll(async () => {
  await seedUser(db(), { id: OWNER, quotaUsedBytes: 5000, quotaTraceCount: 5 });
  await seedUser(db(), { id: ADMIN_ID, email: "admin@example.test" });
});

describe("admin authorization", () => {
  it("401 for anonymous and 403 for non-admins on every admin route", async () => {
    const paths: [string, string][] = [
      ["GET", "/api/v1/admin/overview"],
      ["GET", "/api/v1/admin/reports"],
      ["POST", "/api/v1/admin/quarantine/tr_x"],
      ["POST", "/api/v1/admin/guardrail"],
      ["POST", "/api/v1/admin/users/u/suspend"],
    ];
    for (const [method, path] of paths) {
      const anon = await t.request(path, { method });
      expect(anon.status, path).toBe(401);
      const user = await t.request(path, as(OWNER, { method }));
      expect(user.status, path).toBe(403);
      expect(await err(user)).toBe("FORBIDDEN");
    }
  });
});

describe("quarantine / restore / takedown / dismiss / suspend", () => {
  it("quarantine copies an anon/ blob to quarantine/ and deletes anon/, resolving reports", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 1) });
    await put(`anon/${id}.json.gz`, "evidence");
    await repos.moderation.createReportIfUnderHourlyCap({
      traceId: id,
      reporterIpHash: "h",
      reason: "illegal",
      details: "",
      utcHour: utcHour(t.clock()),
      maxPerHour: 5,
      now: t.clock(),
    });
    const res = await post(`/api/v1/admin/quarantine/${id}`, { reason: "dmca" });
    expect(res.status).toBe(200);
    expect(await exists(`anon/${id}.json.gz`)).toBe(false);
    expect(await (await bucket().get(`quarantine/${id}.json.gz`))?.text()).toBe("evidence");
    const [row] = await rows<{ state: string; r2_key: string; share_token: string | null }>(
      "SELECT state, r2_key, share_token FROM traces WHERE id = ?",
      id,
    );
    expect(row).toMatchObject({
      state: "quarantined",
      r2_key: `quarantine/${id}.json.gz`,
      share_token: null,
    });
    const [rep] = await rows<{ status: string }>("SELECT status FROM abuse_reports WHERE trace_id = ?", id);
    expect(rep?.status).toBe("quarantined");
    expect((await audit("quarantine", id))[0]).toMatchObject({ admin_id: ADMIN_ID, reason: "dmca" });
    // not active any more → cannot quarantine twice
    expect((await post(`/api/v1/admin/quarantine/${id}`, { reason: "again" })).status).toBe(400);
  });

  it("preserves the winning copy when concurrent quarantine and restore requests lose their CAS", async () => {
    const owned = await seedTrace(db(), { id: traceId(P, 7), ownerId: OWNER });
    await put(`traces/${owned}.json.gz`, "evidence");
    for (const action of ["quarantine", "restore"] as const) {
      let copies = 0;
      let release = () => {};
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const underlying = bucket();
      const wrapped = new Proxy(underlying, {
        get(target, prop) {
          if (prop === "put")
            return async (...args: Parameters<R2Bucket["put"]>) => {
              const result = await underlying.put(...args);
              copies++;
              if (copies === 2) release();
              await barrier;
              return result;
            };
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const path = `/api/v1/admin/${action}/${owned}`;
      const init = () => jsonInit("POST", { reason: "check" }, ADMIN_ID);
      const results = await Promise.all([
        t.request(path, init(), { TRACE_BUCKET: wrapped }),
        t.request(path, init(), { TRACE_BUCKET: wrapped }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
      const key = `${action === "quarantine" ? "quarantine" : "traces"}/${owned}.json.gz`;
      expect(await (await bucket().get(key))?.text()).toBe("evidence");
    }
  });

  it("preserves a restored blob when quarantine resumes its old-key cleanup", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 8), ownerId: OWNER });
    await put(`traces/${id}.json.gz`, "evidence");
    let signalCas = () => {};
    let release = () => {};
    const casDone = new Promise<void>((resolve) => {
      signalCas = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const paused = makeCoreApp({
      traces: {
        ...repos.traces,
        async quarantineTrace(input) {
          const result = await repos.traces.quarantineTrace(input);
          signalCas();
          await barrier;
          return result;
        },
      },
    });
    const quarantine = paused.request(
      `/api/v1/admin/quarantine/${id}`,
      jsonInit("POST", { reason: "check" }, ADMIN_ID),
    );
    await casDone;
    try {
      expect((await post(`/api/v1/admin/restore/${id}`)).status).toBe(200);
    } finally {
      release();
    }
    expect((await quarantine).status).toBe(200);
    expect(await (await bucket().get(`traces/${id}.json.gz`))?.text()).toBe("evidence");
  });

  it("restore brings an owned trace back as private and rejects anonymous traces", async () => {
    const owned = await seedTrace(db(), {
      id: traceId(P, 2),
      ownerId: OWNER,
      visibility: "unlisted_link",
      shareToken: "RestoreTok000000001",
    });
    await put(`traces/${owned}.json.gz`, "owned-blob");
    expect((await post(`/api/v1/admin/quarantine/${owned}`, { reason: "check" })).status).toBe(200);
    expect(await exists(`quarantine/${owned}.json.gz`)).toBe(true);
    expect((await post(`/api/v1/admin/restore/${owned}`)).status).toBe(200);
    expect(await exists(`quarantine/${owned}.json.gz`)).toBe(false);
    expect(await (await bucket().get(`traces/${owned}.json.gz`))?.text()).toBe("owned-blob");
    const [row] = await rows<{
      state: string;
      visibility: string;
      share_token: string | null;
      r2_key: string;
    }>("SELECT state, visibility, share_token, r2_key FROM traces WHERE id = ?", owned);
    expect(row).toMatchObject({
      state: "active",
      visibility: "private",
      share_token: null,
      r2_key: `traces/${owned}.json.gz`,
    });
    expect((await audit("restore", owned)).length).toBe(1);

    const anon = await seedTrace(db(), { id: traceId(P, 3) });
    await put(`anon/${anon}.json.gz`);
    await post(`/api/v1/admin/quarantine/${anon}`, { reason: "x" });
    const rejected = await post(`/api/v1/admin/restore/${anon}`);
    expect(rejected.status).toBe(400);
    expect(await err(rejected)).toBe("VALIDATION_ERROR");
    expect(await exists(`quarantine/${anon}.json.gz`)).toBe(true);
  });

  it("takedown deletes the blob, blocks the hash, suspends the owner and resolves reports", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 4), ownerId: OWNER, sha256: "ab".repeat(32) });
    await put(`traces/${id}.json.gz`);
    await repos.moderation.createReportIfUnderHourlyCap({
      traceId: id,
      reporterIpHash: "h2",
      reason: "malware",
      details: "",
      utcHour: utcHour(t.clock()),
      maxPerHour: 5,
      now: t.clock(),
    });
    const res = await post(`/api/v1/admin/takedown/${id}`, { reason: "malware", suspendOwner: true });
    expect(res.status).toBe(200);
    expect(await exists(`traces/${id}.json.gz`)).toBe(false);
    expect(await repos.moderation.isHashBlocked("ab".repeat(32))).toBe(true);
    const [st] = await rows<{ state: string }>("SELECT state FROM traces WHERE id = ?", id);
    expect(st?.state).toBe("deleted");
    const [rep] = await rows<{ status: string }>("SELECT status FROM abuse_reports WHERE trace_id = ?", id);
    expect(rep?.status).toBe("taken_down");
    const [prof] = await rows<{ status: string }>(
      "SELECT status FROM user_profiles WHERE user_id = ?",
      OWNER,
    );
    expect(prof?.status).toBe("suspended");
    expect((await audit("takedown", id)).length).toBe(1);
    expect((await audit("suspend_user", OWNER)).length).toBe(1);
    // unsuspend for later tests
    expect(
      (await post(`/api/v1/admin/users/${OWNER}/suspend`, { suspended: false, reason: "appeal" })).status,
    ).toBe(200);
    expect((await audit("unsuspend_user", OWNER)).length).toBe(1);
  });

  it("takedown still blocks the hash and suspends the owner after the owner deleted the trace", async () => {
    const owner = await seedUser(db(), { id: "user_deleter_d" });
    const sha256 = "cd".repeat(32);
    const id = await seedTrace(db(), { id: traceId(P, 11), ownerId: owner, sha256 });
    await put(`traces/${id}.json.gz`);
    await repos.moderation.createReportIfUnderHourlyCap({
      traceId: id,
      reporterIpHash: "h11",
      reason: "malware",
      details: "",
      utcHour: utcHour(t.clock()),
      maxPerHour: 5,
      now: t.clock(),
    });
    expect((await t.request(`/api/v1/traces/${id}`, as(owner, { method: "DELETE" }))).status).toBe(204);

    const res = await post(`/api/v1/admin/takedown/${id}`, { reason: "malware", suspendOwner: true });
    expect(res.status).toBe(200);
    expect(await repos.moderation.isHashBlocked(sha256)).toBe(true);
    const reps = await rows<{ status: string }>("SELECT status FROM abuse_reports WHERE trace_id = ?", id);
    expect(reps.map((r) => r.status)).toEqual(["taken_down"]);
    expect((await audit("takedown", id)).length).toBe(1);
    expect((await audit("suspend_user", owner)).length).toBe(1);
    const [prof] = await rows("SELECT status FROM user_profiles WHERE user_id = ?", owner);
    expect(prof).toEqual({ status: "suspended" });

    // Repeating it is safe, and does not claim the already suspended owner was suspended again.
    expect(
      (await post(`/api/v1/admin/takedown/${id}`, { reason: "malware", suspendOwner: true })).status,
    ).toBe(200);
    expect((await audit("suspend_user", owner)).length).toBe(1);

    expect((await post(`/api/v1/admin/takedown/${traceId(P, 99)}`, { reason: "x" })).status).toBe(404);
  });

  it("takedown refuses to suspend the calling admin before deleting anything", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 12), ownerId: ADMIN_ID, sha256: "ef".repeat(32) });
    await put(`traces/${id}.json.gz`);
    const res = await post(`/api/v1/admin/takedown/${id}`, { reason: "oops", suspendOwner: true });
    expect(res.status).toBe(400);
    expect(await exists(`traces/${id}.json.gz`)).toBe(true);
    expect((await repos.traces.findById(id))?.state).toBe("active");
    expect(await repos.moderation.isHashBlocked("ef".repeat(32))).toBe(false);
    // Taking down the admin's own trace without the suspension is still allowed.
    expect((await post(`/api/v1/admin/takedown/${id}`, { reason: "mine" })).status).toBe(200);
  });

  it("repeating a suspend or unsuspend succeeds without a second audit entry", async () => {
    const user = await seedUser(db(), { id: "user_repeat_d" });
    const setSuspended = (id: string, suspended: boolean) =>
      post(`/api/v1/admin/users/${id}/suspend`, { suspended, reason: "r" });
    for (const [suspended, action] of [
      [true, "suspend_user"],
      [false, "unsuspend_user"],
    ] as const) {
      expect((await setSuspended(user, suspended)).status).toBe(200);
      expect((await setSuspended(user, suspended)).status).toBe(200);
      expect((await audit(action, user)).length).toBe(1);
    }
    const deleting = await seedUser(db(), { id: "user_deleting_d", status: "deleting" });
    for (const suspended of [true, false]) {
      expect((await setSuspended(deleting, suspended)).status).toBe(404);
      expect((await setSuspended("user_missing", suspended)).status).toBe(404);
    }
  });

  it("takedown of a quarantined trace resolves its quarantined reports to taken_down", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 9), ownerId: OWNER });
    await put(`traces/${id}.json.gz`);
    await repos.moderation.createReportIfUnderHourlyCap({
      traceId: id,
      reporterIpHash: "h9",
      reason: "illegal",
      details: "",
      utcHour: utcHour(t.clock()),
      maxPerHour: 5,
      now: t.clock(),
    });
    expect((await post(`/api/v1/admin/quarantine/${id}`, { reason: "dmca evidence" })).status).toBe(200);
    const [quarantined] = await rows<{ status: string }>(
      "SELECT status FROM abuse_reports WHERE trace_id = ?",
      id,
    );
    expect(quarantined?.status).toBe("quarantined");

    expect((await post(`/api/v1/admin/takedown/${id}`, { reason: "confirmed illegal" })).status).toBe(200);
    const reps = await rows<{ status: string }>("SELECT status FROM abuse_reports WHERE trace_id = ?", id);
    expect(reps.map((r) => r.status)).toEqual(["taken_down"]);
  });

  it("restoring a quarantined trace dismisses its quarantined reports", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 10), ownerId: OWNER });
    await put(`traces/${id}.json.gz`);
    await repos.moderation.createReportIfUnderHourlyCap({
      traceId: id,
      reporterIpHash: "h10",
      reason: "illegal",
      details: "",
      utcHour: utcHour(t.clock()),
      maxPerHour: 5,
      now: t.clock(),
    });
    expect((await post(`/api/v1/admin/quarantine/${id}`, { reason: "dmca evidence" })).status).toBe(200);
    expect((await post(`/api/v1/admin/restore/${id}`)).status).toBe(200);
    const reps = await rows<{ status: string }>("SELECT status FROM abuse_reports WHERE trace_id = ?", id);
    expect(reps.map((r) => r.status)).toEqual(["dismissed"]);
  });

  it("dismiss resolves one open report once; suspend revokes sessions and cannot target the admin", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 5) });
    const rep = await repos.moderation.createReportIfUnderHourlyCap({
      traceId: id,
      reporterIpHash: "h3",
      reason: "spam",
      details: "",
      utcHour: utcHour(t.clock()),
      maxPerHour: 5,
      now: t.clock(),
    });
    if (!rep.ok) throw new Error("report not created");
    const list = (await (
      await t.request("/api/v1/admin/reports", as(ADMIN_ID))
    ).json()) as AdminReportsResponse;
    expect(list.items.some((r) => r.id === rep.reportId)).toBe(true);
    expect((await post(`/api/v1/admin/reports/${rep.reportId}/dismiss`, { reason: "fine" })).status).toBe(
      200,
    );
    expect((await post(`/api/v1/admin/reports/${rep.reportId}/dismiss`)).status).toBe(404);
    expect((await audit("dismiss_report", rep.reportId))[0]?.reason).toBe("fine");

    expect(
      (await post(`/api/v1/admin/users/${ADMIN_ID}/suspend`, { suspended: true, reason: "x" })).status,
    ).toBe(400);
    expect(
      (await post("/api/v1/admin/users/user_missing/suspend", { suspended: true, reason: "x" })).status,
    ).toBe(404);
    const ok = await post(`/api/v1/admin/users/${OWNER}/suspend`, { suspended: true, reason: "abuse" });
    expect(ok.status).toBe(200);
    expect((await audit("suspend_user", OWNER)).length).toBeGreaterThan(0);
    await post(`/api/v1/admin/users/${OWNER}/suspend`, { suspended: false, reason: "done" });
  });
});

describe("guardrail + overview", () => {
  it("admin update persists, audits, and force_on blocks uploads while reads/deletes pass", async () => {
    const res = await withGuardrail.request(
      "/api/v1/admin/guardrail",
      jsonInit("POST", { mode: "force_on", maxDailyUploads: 5 }, ADMIN_ID),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { guardrail: { mode: string; tripped: boolean } }).guardrail).toMatchObject(
      {
        mode: "force_on",
        tripped: true,
        maxDailyUploads: 5,
      },
    );
    expect(await withGuardrail.services.guardrail.isUploadBlocked()).toBe(true);
    expect((await audit("guardrail_update", "guardrail")).length).toBe(1);

    const id = await seedTrace(db(), { id: traceId(P, 6), ownerId: OWNER });
    await put(`traces/${id}.json.gz`);
    expect((await withGuardrail.request(`/api/v1/traces/${id}`, as(OWNER))).status).toBe(200);
    expect(
      (await withGuardrail.request(`/api/v1/traces/${id}`, as(OWNER, { method: "DELETE" }))).status,
    ).toBe(204);

    const bad = await withGuardrail.request(
      "/api/v1/admin/guardrail",
      jsonInit("POST", { mode: "nope" }, ADMIN_ID),
    );
    expect(bad.status).toBe(400);
    await withGuardrail.request("/api/v1/admin/guardrail", jsonInit("POST", { mode: "auto" }, ADMIN_ID));
    expect(await withGuardrail.services.guardrail.isUploadBlocked()).toBe(false);
  });

  it("overview returns a schema-valid rollup", async () => {
    const res = await withGuardrail.request("/api/v1/admin/overview", as(ADMIN_ID));
    expect(res.status).toBe(200);
    const body = AdminOverviewResponseSchema.parse(await res.json()) as AdminOverviewResponse;
    expect(body.analytics30d).toBeNull();
    expect(body.storage.maxBytes).toBe(100 * 1024 ** 3);
    expect(body.guardrail.mode).toBe("auto");
    expect(body.users.total).toBeGreaterThan(0);
    expect(body.topUsers.length).toBeGreaterThan(0);
    for (const u of body.topUsers) {
      expect(["active", "suspended", "deleting"]).toContain(u.status);
    }
  });
});

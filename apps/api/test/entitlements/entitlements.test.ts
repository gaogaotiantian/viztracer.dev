import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SESSION_COOKIE_NAME } from "@vt/auth";
import {
  AdminEntitlementsResponseSchema,
  DAY_MS,
  MeResponseSchema,
  NEVER_EXPIRES_AT,
  RefreshEntitlementsResponseSchema,
  SPONSORS_UNCONFIRMED_GRACE_MS,
  TIER_LIMITS,
  UploadResponseSchema,
} from "@vt/contracts";
import type { AppEnv } from "@vt/contracts/env";
import { createRepos } from "@vt/db";
import { createRecordingSink, seedTrace, seedUser } from "@vt/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runReconcile } from "../../src/jobs/cron-reconcile";
import { runSponsorsSync } from "../../src/jobs/sponsors-sync";
import { authContext } from "../../src/middleware/auth";
import { createAdminRoutes } from "../../src/routes/admin";
import { createAuthRoutes } from "../../src/routes/auth";
import { createEntitlementRoutes } from "../../src/routes/entitlements";
import { createTraceRoutes } from "../../src/routes/traces";
import { createUploadRoutes } from "../../src/routes/uploads";
import { type ApiApp, makeTestApp, stubGuardrail } from "../harness";
import { putUpload, validTraceBytes } from "../uploads/helpers";

const SPONSORS_ENV = { GITHUB_SPONSORS_TOKEN: "ghp_secret_token", GITHUB_SPONSORS_MAINTAINER_ID: "42" };
const repos = createRepos(env.DB);
const HOUR = 60 * 60 * 1000;
let seq = 0;

const mount = (app: ApiApp) => {
  app.use("*", authContext());
  app.route("/", createAuthRoutes());
  app.route("/", createEntitlementRoutes());
  app.route("/", createUploadRoutes());
  app.route("/", createTraceRoutes());
  app.route("/", createAdminRoutes());
};

/** A real session cookie, signed the way Better Auth signs it. */
async function signIn(userId: string): Promise<{ Cookie: string }> {
  const token = `tok_ent_${++seq}`;
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, token, expires_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 1, 1)",
  )
    .bind(`sess_${token}`, userId, token, Date.now() + DAY_MS)
    .run();
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.BETTER_AUTH_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)));
  return { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(`${token}.${b64}`)}` };
}

async function linkGithub(userId: string, githubUserId: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO accounts (id, user_id, provider_id, account_id, created_at, updated_at) VALUES (?1, ?2, 'github', ?3, 1, 1)",
  )
    .bind(`acc_ent_${++seq}`, userId, githubUserId)
    .run();
}

interface Node {
  id: string;
  isActive?: boolean;
  isOneTimePayment?: boolean;
  cents?: number | null;
  sponsor?: { __typename: string; databaseId?: number } | null;
}

const node = (n: Node): unknown => ({
  id: n.id,
  isActive: n.isActive ?? true,
  isOneTimePayment: n.isOneTimePayment ?? false,
  tier: n.cents === null ? null : { monthlyPriceInCents: n.cents ?? 700 },
  sponsorEntity: n.sponsor === undefined ? { __typename: "User", databaseId: 1 } : n.sponsor,
});

/** A fake GitHub GraphQL endpoint serving `pages` in order; records the requests it saw. */
function github(pages: unknown[][], viewerId = 42) {
  const seen: { auth: string | null; cursor: unknown }[] = [];
  const impl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { variables: { cursor: unknown } };
    seen.push({ auth: new Headers(init?.headers).get("Authorization"), cursor: body.variables.cursor });
    const i = seen.length - 1;
    return Response.json({
      data: {
        viewer: {
          databaseId: viewerId,
          sponsorshipsAsMaintainer: {
            pageInfo: { hasNextPage: i < pages.length - 1, endCursor: i < pages.length - 1 ? `c${i}` : null },
            nodes: pages[i] ?? [],
          },
        },
      },
    });
  }) as typeof fetch;
  return { impl, seen };
}

const user = (githubUserId: number) => ({ __typename: "User", databaseId: githubUserId });

function syncServices(now: number) {
  const obs = createRecordingSink();
  return { entitlements: repos.entitlements, obs, now: () => now };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GitHub Sponsors sync", () => {
  it("applies the qualifying rule across pages and stores nothing about non-users", async () => {
    const sponsor = await seedUser(env.DB);
    const cheap = await seedUser(env.DB);
    const oneTime = await seedUser(env.DB);
    const org = await seedUser(env.DB);
    await linkGithub(sponsor, "5001");
    await linkGithub(cheap, "5002");
    await linkGithub(oneTime, "5003");
    await linkGithub(org, "5004");
    const gh = github([
      [
        node({ id: "S_ok", cents: 700, sponsor: user(5001) }),
        node({ id: "S_cheap", cents: 699, sponsor: user(5002) }),
        node({ id: "S_once", isOneTimePayment: true, cents: 5000, sponsor: user(5003) }),
      ],
      [
        node({ id: "S_org", cents: 5000, sponsor: { __typename: "Organization", databaseId: 5004 } }),
        node({ id: "S_stranger", cents: 5000, sponsor: user(5999) }),
        node({ id: "S_no_entity", sponsor: null }),
        node({ id: "S_no_tier", cents: null, sponsor: user(5001) }),
      ],
    ]);
    const result = await runSponsorsSync(SPONSORS_ENV, syncServices(Date.now()), { fetch: gh.impl });
    // Reported: the node with no tier, and the qualifying sponsorship whose sponsor GitHub did not show.
    expect(result).toEqual({ status: "ok", qualifying: 2, confirmed: 1, unreadable: 2 });
    expect(gh.seen).toEqual([
      { auth: "Bearer ghp_secret_token", cursor: null },
      { auth: "Bearer ghp_secret_token", cursor: "c0" },
    ]);
    expect(await repos.entitlements.getTier(sponsor)).toBe("pro");
    for (const id of [cheap, oneTime, org]) expect(await repos.entitlements.getTier(id)).toBe("free");
    const stored = await env.DB.prepare(
      "SELECT external_id FROM entitlements WHERE external_id LIKE 'S_%'",
    ).all();
    expect(stored.results).toEqual([{ external_id: "S_ok" }]);
  });

  it("confirms nothing when GitHub's answer cannot be trusted, and never logs the token", async () => {
    const sponsor = await seedUser(env.DB);
    await linkGithub(sponsor, "5101");
    const page = [node({ id: "S_untrusted", sponsor: user(5101) })];
    const ok = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;
    const viewer = (nodes: unknown[]) => ({
      viewer: {
        databaseId: 42,
        sponsorshipsAsMaintainer: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
      },
    });
    const untrusted: [string, typeof fetch][] = [
      ["HTTP 401", (async () => new Response("Bad credentials", { status: 401 })) as unknown as typeof fetch],
      ["errors in a 200 body", ok({ data: viewer(page), errors: [{ message: "rate limited" }] })],
      ["another account's token", github([page], 7).impl],
      ["not JSON", (async () => new Response("<html>")) as unknown as typeof fetch],
      ["network failure", (async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch],
    ];
    for (const [name, impl] of untrusted) {
      const services = syncServices(Date.now());
      const result = await runSponsorsSync(SPONSORS_ENV, services, { fetch: impl });
      expect(result.status, name).toBe("failed");
      expect(JSON.stringify([result, services.obs.logs]), name).not.toContain("ghp_secret_token");
    }
    expect(await repos.entitlements.getTier(sponsor)).toBe("free");
    expect(await runSponsorsSync({}, syncServices(Date.now()), { fetch: github([page]).impl })).toEqual({
      status: "off",
    });
  });
});

describe("hourly Cron", () => {
  const cron = (now: number, sponsorsEnv: object, fetchImpl: typeof fetch) =>
    runReconcile(
      { ...env, ...sponsorsEnv },
      {
        traces: repos.traces,
        moderation: repos.moderation,
        entitlements: repos.entitlements,
        obs: createRecordingSink(),
        now: () => now,
      },
      { fetch: fetchImpl },
    );

  it("an outage never downgrades; 72 hours without confirmation does, and both are reported", async () => {
    const sponsor = await seedUser(env.DB);
    await linkGithub(sponsor, "5201");
    const kept = await seedTrace(env.DB, { ownerId: sponsor, expiresAt: Date.now() + 365 * DAY_MS });
    const start = Date.now();
    const up = github([[node({ id: "S_cron", sponsor: user(5201) })]]).impl;
    const down = (async () => new Response("", { status: 502 })) as unknown as typeof fetch;

    // A sponsorship GitHub returns in a shape we cannot read is reported, and the sync is tried again an hour later.
    const garbled = github([
      [node({ id: "S_cron", sponsor: user(5201) }), node({ id: "S_bad", sponsor: { __typename: "User" } })],
    ]).impl;
    expect((await cron(start, SPONSORS_ENV, garbled)).errors.join("\n")).toMatch(
      /sponsors_sync: 1 sponsorships could not be read/,
    );

    const first = await cron(start, SPONSORS_ENV, up);
    expect(first.sponsors).toMatchObject({ status: "ok", confirmed: 1 });
    expect(first.errors).toEqual([]);

    // Once a day: the next hours leave GitHub alone, and the repair still runs.
    const idle = github([[]]);
    const manual = await seedUser(env.DB);
    await repos.entitlements.grantManual({
      userId: manual,
      tier: "pro",
      expiresAt: start + 2 * HOUR,
      adminId: "adm",
      reason: "test",
      now: start,
    });
    for (const hour of [1, 23]) {
      const report = await cron(start + hour * HOUR, SPONSORS_ENV, idle.impl);
      expect(report.sponsors).toEqual({ status: "not_due" });
      expect(report.errors).toEqual([]);
    }
    expect(idle.seen).toHaveLength(0);
    expect(await repos.entitlements.getTier(manual)).toBe("free");
    // Due again after a day, and retried every hour until one succeeds.
    for (const hour of [24, 25]) {
      expect((await cron(start + hour * HOUR, SPONSORS_ENV, down)).sponsors.status).toBe("failed");
    }
    expect(await repos.entitlements.getTier(sponsor)).toBe("pro");
    expect((await repos.traces.findById(kept))?.expiresAt).toBe(NEVER_EXPIRES_AT);

    const outage = await cron(start + SPONSORS_UNCONFIRMED_GRACE_MS, SPONSORS_ENV, down);
    expect(outage.sponsors.status).toBe("failed");
    expect(outage.errors.join("\n")).toMatch(/sponsors_sync: GitHub answered HTTP 502/);
    expect(outage.anomalies).toBe(true);
    expect(await repos.entitlements.getTier(sponsor)).toBe("pro");

    // The token was removed while sponsors still hold Pro: reported while there is time to fix it.
    const unconfigured = await cron(start + SPONSORS_UNCONFIRMED_GRACE_MS, {}, up);
    expect(unconfigured.errors.join("\n")).toMatch(/not configured while \d+ Sponsors grants are active/);

    const late = start + SPONSORS_UNCONFIRMED_GRACE_MS + 1;
    const expired = await cron(late, SPONSORS_ENV, down);
    expect(expired.entitlements.ended).toBeGreaterThanOrEqual(1);
    expect(await repos.entitlements.getTier(sponsor)).toBe("free");
    expect((await repos.traces.findById(kept))?.expiresAt).toBe(late + 60 * DAY_MS);
  });
});

describe("GitHub Sponsors webhook", () => {
  const SECRET = "whsec_test";
  const WEBHOOK_ENV = { ...SPONSORS_ENV, GITHUB_SPONSORS_WEBHOOK_SECRET: SECRET };
  const t = makeTestApp(mount);

  async function sign(body: string, secret = SECRET): Promise<string> {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
    return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  /** Sent the way GitHub sends it: no Origin, no cookie. */
  async function deliver(
    payload: unknown,
    opts: { event?: string; signature?: string; env?: object; headers?: Record<string, string> } = {},
  ): Promise<number> {
    const body = JSON.stringify(payload);
    const req = new Request("https://app.test/api/v1/webhooks/github-sponsors", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": opts.event ?? "sponsorship",
        "X-Hub-Signature-256": opts.signature ?? (await sign(body)),
        ...opts.headers,
      },
      body,
    });
    const ctx = createExecutionContext();
    const res = await t.app.fetch(req, { ...(env as unknown as AppEnv), ...(opts.env ?? WEBHOOK_ENV) }, ctx);
    await waitOnExecutionContext(ctx);
    return res.status;
  }
  const event = (action: string, id: string) => ({ action, sponsorship: { node_id: id } });
  /** What GitHub's API lists from now on. */
  const listed = (nodes: unknown[]) => {
    const seen = { count: 0 };
    vi.spyOn(globalThis, "fetch").mockImplementation((async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.count++;
      return github([nodes]).impl(url, init);
    }) as typeof fetch);
    return seen;
  };

  it("accepts only GitHub's signature, and syncs only for changes that took effect", async () => {
    const calls = listed([]);
    const created = event("created", "S_sig");
    expect(await deliver(created, { env: SPONSORS_ENV })).toBe(404); // no secret configured
    expect(await deliver(created, { signature: "" })).toBe(401);
    expect(await deliver(created, { signature: await sign(JSON.stringify(created), "other") })).toBe(401);
    expect(await deliver(created, { signature: await sign("{}") })).toBe(401);
    expect(await deliver({ ...created, pad: "x".repeat(300 * 1024) })).toBe(413);
    // The Origin exemption is not for browsers.
    expect(await deliver(created, { headers: { Origin: "https://evil.test" } })).toBe(403);
    expect(await deliver(created, { headers: { Cookie: "a=b" } })).toBe(403);
    expect(await deliver({ zen: "hi" }, { event: "ping" })).toBe(200);
    for (const action of ["edited", "pending_cancellation", "pending_tier_change"]) {
      expect(await deliver(event(action, "S_sig")), action).toBe(200);
    }
    expect(calls.count).toBe(0);
    expect(await deliver(created)).toBe(200);
    // Fields GitHub does not document may be missing: still a trigger.
    expect(await deliver({ action: "cancelled" })).toBe(200);
    expect(calls.count).toBe(2);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 502 }));
    expect(await deliver(created)).toBe(500); // shows as failed on GitHub
  });

  it("turns Pro on at once, and off at once only when the event and GitHub's list agree", async () => {
    const sponsor = await seedUser(env.DB);
    await linkGithub(sponsor, "5601");
    const active = node({ id: "S_hook", sponsor: user(5601) });
    const tier = () => repos.entitlements.getTier(sponsor);
    const step = async (payload: unknown, nodes: unknown[], status = 200) => {
      t.clock.advance(1000);
      listed(nodes);
      expect(await deliver(payload)).toBe(status);
      return tier();
    };
    expect(await step(event("created", "S_hook"), [active])).toBe("pro");
    // A replayed cancellation while the sponsorship is live, a tier change GitHub's list briefly omits, someone else's
    // cancellation, and a list with an unreadable entry: none is proof.
    expect(await step(event("cancelled", "S_hook"), [active])).toBe("pro");
    expect(await step(event("tier_changed", "S_hook"), [])).toBe("pro");
    expect(await step(event("cancelled", "S_elsewhere"), [])).toBe("pro");
    expect(await step(event("cancelled", "S_hook"), [node({ id: "S_hidden", sponsor: null })], 500)).toBe(
      "pro",
    );

    expect(await step(event("cancelled", "S_hook"), [])).toBe("free");
    expect(await step(event("created", "S_hook"), [active])).toBe("pro");
    const cheap = node({ id: "S_hook", cents: 300, sponsor: user(5601) });
    expect(await step(event("tier_changed", "S_hook"), [cheap])).toBe("free");
  });
});

describe("Pro over the API", () => {
  it("check now: needs GitHub, runs the sync once a minute for everyone, and reports the new tier", async () => {
    const t = makeTestApp(mount);
    const sponsor = await seedUser(env.DB);
    const noGithub = await seedUser(env.DB);
    await linkGithub(sponsor, "5301");
    const cookie = await signIn(sponsor);
    const refresh = async (headers: Record<string, string>, sponsorsEnv: object = SPONSORS_ENV) => {
      const res = await t.request(
        "/api/v1/me/entitlements/refresh",
        { method: "POST", headers },
        sponsorsEnv,
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const gh = github([[node({ id: "S_now", sponsor: user(5301) })]]);
    vi.spyOn(globalThis, "fetch").mockImplementation(gh.impl);

    expect((await refresh({})).status).toBe(401);
    expect(await refresh(cookie, {})).toMatchObject({
      status: 200,
      body: { status: "unavailable", tier: "free" },
    });
    expect(await refresh(await signIn(noGithub))).toMatchObject({
      status: 403,
      body: { error: { details: { reason: "github_not_linked" } } },
    });
    expect(gh.seen).toHaveLength(0);

    const checked = await refresh(cookie);
    expect(RefreshEntitlementsResponseSchema.parse(checked.body)).toEqual({ status: "checked", tier: "pro" });
    // Within the same minute nobody triggers another GitHub call.
    expect((await refresh(cookie)).body).toEqual({ status: "throttled", tier: "pro" });
    expect(gh.seen).toHaveLength(1);

    const me = MeResponseSchema.parse(await (await t.request("/api/v1/me", { headers: cookie })).json());
    expect(me.user).toMatchObject({ tier: "pro", tierSource: "github_sponsors", githubLinked: true });
    expect(me.limits).toEqual(TIER_LIMITS.pro);

    t.clock.advance(60_000);
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (async () => new Response("", { status: 500 })) as unknown as typeof fetch,
    );
    expect((await refresh(cookie)).status).toBe(500);
    expect(await repos.entitlements.getTier(sponsor)).toBe("pro");
  });

  it("admin grants and revokes Pro; only admins, only manual grants", async () => {
    const t = makeTestApp(mount);
    const admin = await signIn(await seedUser(env.DB, { id: "user_admin" }));
    const target = await seedUser(env.DB);
    await linkGithub(target, "5401");
    await repos.entitlements.confirmSponsorships([{ githubUserId: "5401", sponsorshipId: "S_adm" }], t.clock);
    const post = (path: string, body: unknown, headers: Record<string, string>) =>
      t.request(path, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const grantPath = `/api/v1/admin/users/${target}/entitlements`;
    const grantBody = { tier: "pro", days: 30, reason: "contributor" };

    expect((await post(grantPath, grantBody, await signIn(target))).status).toBe(403);
    expect((await post("/api/v1/admin/users/usr_missing/entitlements", grantBody, admin)).status).toBe(404);
    // A field the API does not know is refused, not dropped (which would make the grant permanent).
    const typo = { tier: "pro", expiresAt: t.clock() + DAY_MS, reason: "contributor" };
    expect((await post(grantPath, typo, admin)).status).toBe(400);
    const granted = AdminEntitlementsResponseSchema.parse(
      await (await post(grantPath, grantBody, admin)).json(),
    );
    expect(granted.tier).toBe("pro");
    const manual = granted.items.find((e) => e.source === "manual");
    const sponsors = granted.items.find((e) => e.source === "github_sponsors");
    expect(manual).toMatchObject({ status: "active", currentPeriodEnd: t.clock() + 30 * DAY_MS });

    const revoke = (id: string | undefined) =>
      post(`/api/v1/admin/entitlements/${id}/revoke`, { reason: "mistake" }, admin);
    // A Sponsors grant follows GitHub; it cannot be revoked by hand.
    expect((await revoke(sponsors?.id)).status).toBe(404);
    const revoked = AdminEntitlementsResponseSchema.parse(await (await revoke(manual?.id)).json());
    expect(revoked.items.find((e) => e.id === manual?.id)?.status).toBe("ended");
    expect(revoked.tier).toBe("pro"); // still sponsoring
    const listed = await t.request(grantPath, { headers: admin });
    expect(AdminEntitlementsResponseSchema.parse(await listed.json()).items).toHaveLength(2);
  });

  it("Pro uploads never expire and are not held back by unpaid usage; a stale tier is re-read", async () => {
    const guardrail = stubGuardrail(true); // thresholds tripped by unpaid usage
    const t = makeTestApp(mount, { services: { guardrail } });
    const bytes = await validTraceBytes();
    const free = await seedUser(env.DB);
    const pro = await seedUser(env.DB);
    await repos.entitlements.grantManual({
      userId: pro,
      tier: "pro",
      expiresAt: null,
      adminId: "adm",
      reason: "test",
      now: t.clock(),
    });
    expect((await putUpload(t, bytes, { headers: await signIn(free) })).status).toBe(503);
    const stored = await putUpload(t, bytes, { headers: await signIn(pro) });
    expect(stored.status).toBe(201);
    const { trace } = UploadResponseSchema.parse(await stored.json());
    expect(trace.expiresAt).toBeNull();
    expect((await repos.traces.findById(trace.id))?.expiresAt).toBe(NEVER_EXPIRES_AT);

    // The grant ends between authentication and the reservation: the upload is redone as a Free upload (and Free is
    // blocked by the guardrail), never stored as a never-expiring trace on a Free account.
    const racing = makeTestApp(mount, {
      services: {
        guardrail,
        traces: {
          ...repos.traces,
          async reservePendingRegistered(input) {
            await env.DB.prepare("UPDATE entitlements SET status = 'ended' WHERE user_id = ?1")
              .bind(pro)
              .run();
            await repos.entitlements.repair(racing.clock());
            return repos.traces.reservePendingRegistered(input);
          },
        },
      },
    });
    expect((await putUpload(racing, bytes, { headers: await signIn(pro) })).status).toBe(503);
    guardrail.blocked = false;
    const asFree = await putUpload(racing, bytes, { headers: await signIn(pro) });
    expect(UploadResponseSchema.parse(await asFree.json()).trace.expiresAt).toBe(
      racing.clock() + 30 * DAY_MS,
    );
  });

  it("after a downgrade, expiry cannot be extended while the account is over the Free limits", async () => {
    const t = makeTestApp(mount);
    const uid = await seedUser(env.DB);
    const cookie = await signIn(uid);
    const ids: string[] = [];
    for (let i = 0; i <= (TIER_LIMITS.free.maxStoredTraces ?? 0); i++) {
      ids.push(await seedTrace(env.DB, { ownerId: uid, expiresAt: t.clock() + DAY_MS }));
    }
    const extend = (id: string | undefined, body: object = { extendExpiry: true }) =>
      t.request(`/api/v1/traces/${id}`, {
        method: "PATCH",
        headers: { ...cookie, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const refused = await extend(ids[0], { extendExpiry: true, title: "renamed" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "QUOTA_EXCEEDED" } });
    // Refused as a whole: the title in the same request was not applied either.
    expect((await repos.traces.findById(ids[0] ?? ""))?.title).not.toBe("renamed");
    // Pro has room for all of them: the tier is read with the update, not from the session.
    const grant = await repos.entitlements.grantManual({
      userId: uid,
      tier: "pro",
      expiresAt: null,
      adminId: "adm",
      reason: "test",
      now: t.clock(),
    });
    expect((await extend(ids[2])).status).toBe(200);
    await repos.entitlements.revokeManual({
      id: grant?.id ?? "",
      adminId: "adm",
      reason: "x",
      now: t.clock(),
    });
    expect((await extend(ids[2])).status).toBe(403);
    // Other edits still work, and so does extending once the account is back within its limits.
    expect((await extend(ids[0], { title: "renamed" })).status).toBe(200);
    expect((await t.request(`/api/v1/traces/${ids[1]}`, { method: "DELETE", headers: cookie })).status).toBe(
      204,
    );
    expect((await extend(ids[0])).status).toBe(200);
    // The downgrade gave every trace 60 days; an extension never shortens that.
    expect((await repos.traces.findById(ids[0] ?? ""))?.expiresAt).toBe(t.clock() + 60 * DAY_MS);
  });

  it("Connect GitHub: only GitHub, and only for the account the page shows", async () => {
    const t = makeTestApp(mount);
    const uid = await seedUser(env.DB);
    const cookie = await signIn(uid);
    const link = (query: string, provider: string) =>
      t.request(`/api/auth/link-social${query}`, {
        method: "POST",
        headers: { ...cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ provider, callbackURL: "/settings" }),
      });
    expect((await link("", "github")).status).toBe(403);
    const other = await link("?userId=usr_someone_else", "github");
    expect(await other.json()).toMatchObject({ error: { details: { reason: "account_mismatch" } } });
    expect((await link(`?userId=${uid}`, "google")).status).toBe(403);
    // Passed on to Better Auth, which starts the GitHub authorization.
    const started = await link(`?userId=${uid}`, "github");
    expect(started.status).toBe(200);
    expect(((await started.json()) as { url: string }).url).toMatch(
      /^https:\/\/github\.com\/login\/oauth\/authorize/,
    );
  });
});

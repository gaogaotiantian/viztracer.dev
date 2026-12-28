import { env } from "cloudflare:workers";
import { createAuth, SESSION_COOKIE_NAME } from "@vt/auth";
import { MeResponseSchema } from "@vt/contracts";
import type { AppEnv } from "@vt/contracts/env";
import { seedTrace, seedUser } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { authContext, requireAdmin, requireUser } from "../../src/middleware/auth";
import { createAuthRoutes } from "../../src/routes/auth";
import { type ApiApp, makeTestApp, VIEWER_ORIGIN } from "../harness";

const mount = (app: ApiApp) => {
  app.use("*", authContext());
  app.route("/", createAuthRoutes());
  app.get("/api/v1/user-only", requireUser(), (c) => c.json({ ok: true }));
  app.get("/api/v1/admin-only", requireAdmin(), (c) => c.json({ ok: true }));
};

async function signedCookie(token: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.BETTER_AUTH_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)));
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(`${token}.${b64}`)}`;
}

async function seedSession(userId: string, token: string): Promise<string> {
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, token, expires_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 1, 1)",
  )
    .bind(`sess_${token}`, userId, token, Date.now() + 86_400_000)
    .run();
  return signedCookie(token);
}

describe("session resolution and /me", () => {
  const t = makeTestApp(mount);

  it("anonymous /me returns anonymous tier; no cookie skips session lookup", async () => {
    const res = await t.request("/api/v1/me");
    expect(res.status).toBe(200);
    const me = MeResponseSchema.parse(await res.json());
    expect(me.user).toBeNull();
    expect(me.limits.maxUploadsPerDay).toBe(3);
    expect((await t.request("/api/v1/user-only")).status).toBe(401);
    expect((await t.request("/api/v1/admin-only")).status).toBe(401);
  });

  it("resolves a signed __Host-vt_session cookie; rejects a tampered one", async () => {
    const id = await seedUser(env.DB, { quotaTraceCount: 2, quotaUsedBytes: 99 });
    const cookie = await seedSession(id, "tok_registered_1");
    const res = await t.request("/api/v1/me", { headers: { Cookie: cookie } });
    const me = MeResponseSchema.parse(await res.json());
    expect(me.user?.id).toBe(id);
    expect(me.user?.isAdmin).toBe(false);
    expect(me.limits.maxUploadsPerDay).toBe(15);
    expect(me.usage).toMatchObject({ usedBytes: 99, traceCount: 2 });
    expect((await t.request("/api/v1/user-only", { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await t.request("/api/v1/admin-only", { headers: { Cookie: cookie } })).status).toBe(403);

    const bad = await t.request("/api/v1/me", { headers: { Cookie: `${cookie}x` } });
    expect(MeResponseSchema.parse(await bad.json()).user).toBeNull();
  });

  it("renews the cookie when it extends an active session, but never undoes a sign-out", async () => {
    const id = await seedUser(env.DB);
    const sessionCookies = (res: Response) =>
      res.headers.getSetCookie().filter((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    const headers = { Cookie: await seedSession(id, "tok_renew_1") }; // One day left of 30.

    const [renewed, ...rest] = sessionCookies(await t.request("/api/v1/user-only", { headers }));
    expect(rest).toEqual([]);
    expect(renewed?.startsWith(`${headers.Cookie};`)).toBe(true);
    expect(renewed).toMatch(/Max-Age=2592000/i);
    for (const attribute of [/; Secure/i, /; HttpOnly/i, /SameSite=Lax/i, /Path=\/(;|$)/]) {
      expect(renewed).toMatch(attribute);
    }
    // Just extended, so the next request has nothing to renew.
    expect(sessionCookies(await t.request("/api/v1/user-only", { headers }))).toEqual([]);

    const signOut = await t.request("/api/auth/sign-out", {
      method: "POST",
      headers: {
        Cookie: await seedSession(id, "tok_renew_2"),
        "Content-Type": "application/json",
        Origin: "https://app.test",
      },
      body: "{}",
    });
    expect(sessionCookies(signOut)).toHaveLength(1);
    expect(sessionCookies(signOut)[0]).toMatch(/Max-Age=0/i);
  });

  it("isAdmin only for ids in ADMIN_USER_IDS; suspended and deleting users are blocked", async () => {
    const admin = await seedUser(env.DB, { id: "user_admin" });
    const adminCookie = await seedSession(admin, "tok_admin_1");
    expect((await t.request("/api/v1/admin-only", { headers: { Cookie: adminCookie } })).status).toBe(200);
    const me = MeResponseSchema.parse(
      await (await t.request("/api/v1/me", { headers: { Cookie: adminCookie } })).json(),
    );
    expect(me.user?.isAdmin).toBe(true);

    const lookalike = await seedUser(env.DB, { id: "user_admin2" });
    const lookCookie = await seedSession(lookalike, "tok_look_1");
    expect((await t.request("/api/v1/admin-only", { headers: { Cookie: lookCookie } })).status).toBe(403);

    const sus = await seedUser(env.DB, { status: "suspended" });
    const susRes = await t.request("/api/v1/user-only", {
      headers: { Cookie: await seedSession(sus, "tok_sus_1") },
    });
    expect(susRes.status).toBe(403);
    const del = await seedUser(env.DB, { status: "deleting" });
    const delRes = await t.request("/api/v1/user-only", {
      headers: { Cookie: await seedSession(del, "tok_del_1") },
    });
    expect(delRes.status).toBe(409);
  });
});

describe("Better Auth configuration", () => {
  it("nulls OAuth tokens on account create and update", async () => {
    const id = await seedUser(env.DB, { withProfile: false });
    const auth = createAuth(env as unknown as AppEnv);
    const ctx = await auth.$context;
    const created = await ctx.internalAdapter.createAccount({
      userId: id,
      providerId: "github",
      accountId: "gh-1",
      accessToken: "secret-access",
      refreshToken: "secret-refresh",
      idToken: "secret-id",
      scope: "read:user",
    });
    await ctx.internalAdapter.updateAccount(created.id, { accessToken: "new-secret", idToken: "x" });
    const row = await env.DB.prepare(
      "SELECT access_token, refresh_token, id_token, access_token_expires_at, scope FROM accounts WHERE id = ?",
    )
      .bind(created.id)
      .first();
    expect(row).toEqual({
      access_token: null,
      refresh_token: null,
      id_token: null,
      access_token_expires_at: null,
      scope: null,
    });
  });

  it("user creation ensures a profile", async () => {
    const auth = createAuth(env as unknown as AppEnv);
    const ctx = await auth.$context;
    const user = await ctx.internalAdapter.createUser(
      {
        name: "N",
        email: "new@example.test",
        emailVerified: true,
      },
      { method: "oauth" },
    );
    const row = await env.DB.prepare("SELECT status FROM user_profiles WHERE user_id = ?")
      .bind(user.id)
      .first();
    expect(row).toEqual({ status: "active" });
  });

  it("session cookie is exactly __Host-vt_session with strict attributes and no Domain", async () => {
    const t = makeTestApp(mount);
    const id = await seedUser(env.DB);
    const cookie = await seedSession(id, "tok_signout_1");
    const res = await t.request("/api/auth/sign-out", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", Origin: "https://app.test" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    const session = cookies.find((c) => c.startsWith("__Host-vt_session="));
    expect(session).toBeDefined();
    expect(session).toMatch(/Max-Age=0/i);
    expect(session).toMatch(/; Secure/i);
    expect(session).toMatch(/; HttpOnly/i);
    expect(session).toMatch(/SameSite=Lax/i);
    expect(session).toMatch(/Path=\//);
    for (const c of cookies) {
      expect(c).not.toMatch(/Domain=/i);
      expect(c.startsWith("__Host-")).toBe(true);
    }
  });
});

describe("DELETE /api/v1/me", () => {
  const t = makeTestApp(mount);

  it("deletes the account with active, expired, deleted and quarantined traces", async () => {
    const id = await seedUser(env.DB);
    const cookie = await seedSession(id, "tok_victim_1");
    await env.DB.prepare(
      "INSERT INTO accounts (id, user_id, provider_id, account_id, created_at, updated_at) VALUES ('acc_v', ?1, 'github', 'v1', 1, 1)",
    )
      .bind(id)
      .run();
    const put = async (key: string) => env.TRACE_BUCKET.put(key, "data");
    const active = await seedTrace(env.DB, { ownerId: id, title: "secret title" });
    const expired = await seedTrace(env.DB, { ownerId: id, expiresAt: 1 });
    const deleted = await seedTrace(env.DB, { ownerId: id, state: "deleted" });
    const quarantined = await seedTrace(env.DB, { ownerId: id, state: "quarantined" });
    const rows = await env.DB.prepare("SELECT id, r2_key FROM traces WHERE owner_id = ?").bind(id).all<{
      id: string;
      r2_key: string;
    }>();
    for (const r of rows.results) await put(r.r2_key);
    const keyOf = (traceId: string) => rows.results.find((r) => r.id === traceId)?.r2_key ?? "";

    // The page must name the account it shows: a stale tab's confirmation for someone else deletes nothing.
    for (const path of ["/api/v1/me", "/api/v1/me?userId=user_someone_else"]) {
      const stale = await t.request(path, { method: "DELETE", headers: { Cookie: cookie } });
      expect(stale.status).toBe(403);
      expect(await stale.json()).toMatchObject({ error: { details: { reason: "account_mismatch" } } });
      expect(stale.headers.getSetCookie().some((c) => /Max-Age=0/i.test(c))).toBe(false);
    }
    expect(await env.DB.prepare("SELECT 1 AS x FROM users WHERE id = ?").bind(id).first()).not.toBeNull();

    const res = await t.request(`/api/v1/me?userId=${id}`, { method: "DELETE", headers: { Cookie: cookie } });
    expect(res.status).toBe(204);
    // Only the clearing cookie: this session was due for renewal, which must not be sent as well.
    expect(res.headers.getSetCookie().filter((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`))).toEqual([
      expect.stringMatching(/Max-Age=0/i),
    ]);
    const setCookie = res.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=;`);
    expect(setCookie).toContain("Max-Age=0");
    expect(setCookie).toContain("Secure");
    expect(setCookie).not.toContain("Domain");

    for (const table of ["users", "sessions", "accounts", "user_profiles"]) {
      const col = table === "users" ? "id" : "user_id";
      expect(
        await env.DB.prepare(`SELECT 1 AS x FROM ${table} WHERE ${col} = ?`).bind(id).first(),
      ).toBeNull();
    }
    const after = await env.DB.prepare(
      "SELECT id, owner_id, state, title, r2_purged_at FROM traces WHERE id IN (?, ?, ?, ?)",
    )
      .bind(active, expired, deleted, quarantined)
      .all<{
        id: string;
        owner_id: string | null;
        state: string;
        title: string;
        r2_purged_at: number | null;
      }>();
    for (const r of after.results) {
      expect(r.owner_id).toBeNull();
      if (r.id === quarantined) {
        expect(r.state).toBe("quarantined");
        expect(r.r2_purged_at).toBeNull();
        expect(await env.TRACE_BUCKET.head(keyOf(r.id))).not.toBeNull();
      } else {
        expect(r.state).toBe("deleted");
        expect(r.title).toBe("[deleted]");
        expect(r.r2_purged_at).not.toBeNull();
        expect(await env.TRACE_BUCKET.head(keyOf(r.id))).toBeNull();
      }
    }
  });

  it("suspended and already-deleting users can still finish deleting their own account", async () => {
    for (const status of ["suspended", "deleting"] as const) {
      const id = await seedUser(env.DB, { status });
      const cookie = await seedSession(id, `tok_rerun_${status}`);
      const res = await t.request(`/api/v1/me?userId=${id}`, {
        method: "DELETE",
        headers: { Cookie: cookie },
      });
      expect(res.status).toBe(204);
      expect(await env.DB.prepare("SELECT 1 AS x FROM users WHERE id = ?").bind(id).first()).toBeNull();
    }
  });

  it("rejects viewer-origin requests and anonymous callers", async () => {
    const id = await seedUser(env.DB);
    const cookie = await seedSession(id, "tok_csrf_1");
    const csrf = await t.request("/api/v1/me", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: VIEWER_ORIGIN },
    });
    expect(csrf.status).toBe(403);
    expect(((await csrf.json()) as { error: { code: string } }).error.code).toBe("INVALID_ORIGIN");
    expect(await env.DB.prepare("SELECT 1 AS x FROM users WHERE id = ?").bind(id).first()).not.toBeNull();
    expect((await t.request("/api/v1/me", { method: "DELETE" })).status).toBe(401);
  });
});

it("disables incomplete OAuth providers while configured providers still redirect", async () => {
  const auth = createAuth({ ...(env as unknown as AppEnv), GITHUB_CLIENT_SECRET: "", GOOGLE_CLIENT_ID: "" });
  const start = (provider: string) =>
    auth.handler(
      new Request(`${env.APP_ORIGIN}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { Origin: env.APP_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ provider, callbackURL: "/dashboard" }),
      }),
    );
  for (const provider of ["github", "google"]) {
    const response = await start(provider);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "PROVIDER_NOT_FOUND" });
  }
  const response = await start("microsoft");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ url: expect.stringContaining("login.microsoftonline.com") });
});

it("sends every OAuth failure back to the app instead of Better Auth's own error page", async () => {
  const t = makeTestApp(mount);
  const vars = { GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "secret" };
  const open = (path: string, cookie = "") =>
    t.request(path, { headers: { Cookie: cookie }, redirect: "manual" }, vars);
  const expectAppError = (res: Response, pathname: string, error: string) => {
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "", env.APP_ORIGIN);
    expect(location.origin + location.pathname).toBe(env.APP_ORIGIN + pathname);
    expect(location.searchParams.get("error")).toBe(error);
  };

  // Cancelled at the provider: the state is known, so the user returns to the page they started from.
  const start = await t.request(
    "/api/auth/sign-in/social",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "github", callbackURL: "/settings", errorCallbackURL: "/settings" }),
    },
    vars,
  );
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  const cookie = start.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const cancelled = "/api/auth/callback/github?error=access_denied&error_description=Hello";
  expectAppError(await open(`${cancelled}&state=${state}`, cookie), "/settings", "access_denied");

  expectAppError(await open(`${cancelled}&state=forged`), "/dashboard", "state_mismatch");
  expectAppError(await open(cancelled), "/dashboard", "state_not_found");
  expectAppError(await open("/api/auth/error?error=x&error_description=Hello"), "/dashboard", "x");
});

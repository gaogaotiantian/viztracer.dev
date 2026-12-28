// Personal Access Tokens through the REAL production app (PLAN §14.5). Token requests use `callRaw`, which adds no
// `Origin`, exactly like the VizTracer CLI.
import { env } from "cloudflare:workers";
import {
  ApiErrorSchema,
  CreateApiTokenResponseSchema,
  encodeUploadMeta,
  HEADERS,
  ListApiTokensResponseSchema,
  ListTracesResponseSchema,
  MeResponseSchema,
  sha256Hex,
  TicketResponseSchema,
  UploadResponseSchema,
} from "@vt/contracts";
import { seedTrace, seedUser } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { APP_ORIGIN, call, callRaw, sessionCookie, traceBytes, VIEWER_ORIGIN } from "./support";

const errorCode = async (res: Response) => ApiErrorSchema.parse(await res.json()).error.code;
const bearer = (secret: string, extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${secret}`,
  ...extra,
});

async function createToken(userId: string, scopes: string[] = ["traces:write"]) {
  const cookie = await sessionCookie(userId);
  const res = await call("/api/v1/tokens", {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ userId, name: "laptop", scopes }),
  });
  expect(res.status).toBe(201);
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  return CreateApiTokenResponseSchema.parse(await res.json());
}

async function uploadInit(secret: string, extra: Record<string, string> = {}): Promise<RequestInit> {
  const bytes = await traceBytes();
  return {
    method: "PUT",
    headers: bearer(secret, {
      "Content-Type": "application/gzip",
      "Content-Length": String(bytes.byteLength),
      [HEADERS.TRACE_META]: encodeUploadMeta({
        title: "From the CLI",
        hasSourceCode: true,
        isScrubbed: false,
      }),
      [HEADERS.TRACE_SHA256]: await sha256Hex(bytes),
      ...extra,
    }),
    body: bytes,
  };
}

describe("CLI flow with a pasted token", () => {
  it("uploads, lists, downloads, shares and deletes without Origin or cookie", async () => {
    const owner = await seedUser(env.DB);
    const { secret, token } = await createToken(owner);
    expect(secret).toMatch(/^vt_pat_[A-Za-z0-9_-]{43}$/);
    expect(token.scopes).toEqual(["traces:read", "traces:write"]); // write implies read
    expect(token.tokenHint).toBe(secret.slice(-4));

    const me = MeResponseSchema.parse(
      await (await callRaw("/api/v1/me", { headers: bearer(secret) })).json(),
    );
    expect(me.user?.id).toBe(owner);
    expect(me.token).toMatchObject({ id: token.id, scopes: token.scopes, expiresAt: token.expiresAt });

    const up = await callRaw("/api/v1/uploads", await uploadInit(secret));
    expect(up.status).toBe(201);
    const { trace, viewUrl } = UploadResponseSchema.parse(await up.json());
    expect(trace.visibility).toBe("private");
    expect(viewUrl).toBe(`${APP_ORIGIN}/t/${trace.id}`);

    const list = ListTracesResponseSchema.parse(
      await (await callRaw("/api/v1/traces", { headers: bearer(secret) })).json(),
    );
    expect(list.items.map((t) => t.id)).toEqual([trace.id]);

    const ticket = await callRaw(`/api/v1/traces/${trace.id}/ticket`, {
      method: "POST",
      headers: bearer(secret),
    });
    expect(TicketResponseSchema.parse(await ticket.json()).downloadUrl).toContain(`${VIEWER_ORIGIN}/dl/`);

    const patch = await callRaw(`/api/v1/traces/${trace.id}`, {
      method: "PATCH",
      headers: bearer(secret, { "Content-Type": "application/json" }),
      body: JSON.stringify({ visibility: "unlisted_link" }),
    });
    expect(((await patch.json()) as { trace: { shareUrl: string } }).trace.shareUrl).toContain("/s/");

    // The Origin waiver covers a missing Origin only; Content-Type rules still apply.
    const foreign = await callRaw(`/api/v1/traces/${trace.id}`, {
      method: "DELETE",
      headers: bearer(secret, { Origin: VIEWER_ORIGIN }),
    });
    expect(await errorCode(foreign)).toBe("INVALID_ORIGIN");
    const wrongType = await callRaw(
      "/api/v1/uploads",
      await uploadInit(secret, { "Content-Type": "text/plain" }),
    );
    expect(await errorCode(wrongType)).toBe("VALIDATION_ERROR");

    const del = await callRaw(`/api/v1/traces/${trace.id}`, { method: "DELETE", headers: bearer(secret) });
    expect(del.status).toBe(204);

    // last_used_at was stamped once; the list never exposes the secret or its hash.
    const listed = await call(`/api/v1/tokens?userId=${owner}`, {
      headers: { Cookie: await sessionCookie(owner) },
    });
    const text = await listed.text();
    expect(text).not.toContain(secret);
    expect(text).not.toContain(await sha256Hex(secret));
    expect(ListApiTokensResponseSchema.parse(JSON.parse(text)).items[0]?.lastUsedAt).toBeTypeOf("number");
  });

  it("a cookie request without Origin is still rejected", async () => {
    const owner = await seedUser(env.DB);
    const res = await callRaw("/api/v1/tokens", {
      method: "POST",
      headers: { Cookie: await sessionCookie(owner), "Content-Type": "application/json" },
      body: JSON.stringify({ userId: owner, name: "x", scopes: ["traces:read"] }),
    });
    expect(await errorCode(res)).toBe("INVALID_ORIGIN");
  });
});

describe("token authentication", () => {
  it("bad, expired and revoked tokens are 401 and never fall back to a valid cookie", async () => {
    const owner = await seedUser(env.DB);
    const cookie = await sessionCookie(owner);
    const { secret, token } = await createToken(owner);
    for (const authorization of [
      "",
      "Bearer",
      `Basic ${secret}`,
      "Bearer not-a-token",
      `Bearer ${secret}x`,
      `Bearer ${secret}, Bearer ${secret}`,
      `Bearer vt_pat_${"A".repeat(43)}`,
    ]) {
      const res = await callRaw("/api/v1/me", { headers: { Authorization: authorization, Cookie: cookie } });
      expect(await errorCode(res), authorization).toBe("UNAUTHORIZED");
    }

    await env.DB.prepare("UPDATE api_tokens SET expires_at = ?2 WHERE id = ?1")
      .bind(token.id, Date.now())
      .run();
    expect((await callRaw("/api/v1/me", { headers: bearer(secret, { Cookie: cookie }) })).status).toBe(401);
    await env.DB.prepare("UPDATE api_tokens SET expires_at = ?2 WHERE id = ?1")
      .bind(token.id, Date.now() + 60_000)
      .run();
    expect((await callRaw("/api/v1/me", { headers: bearer(secret) })).status).toBe(200);

    const revoke = await call(`/api/v1/tokens/${token.id}?userId=${owner}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(revoke.status).toBe(204);
    expect((await callRaw("/api/v1/me", { headers: bearer(secret, { Cookie: cookie }) })).status).toBe(401);
  });

  it("rate-limits per IP before the token lookup", async () => {
    // A valid token is refused by the limiter alone, and the refused request never queries the database.
    const { secret } = await createToken(await seedUser(env.DB));
    const keys: string[] = [];
    const queries: string[] = [];
    const countingDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            queries.push(sql);
            return target.prepare(sql);
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const res = await callRaw(
      "/api/v1/me",
      { headers: bearer(secret) },
      {
        DB: countingDb,
        RL_API: {
          limit: async ({ key }: { key: string }) => {
            keys.push(key);
            return { success: !key.startsWith("token:auth:") };
          },
        },
      },
    );
    expect(await errorCode(res)).toBe("RATE_LIMITED");
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^token:auth:[0-9a-f]{64}$/);
    expect(queries).toEqual([]);
    // Sanity: the same counting database does see the lookup once the limiter allows the request.
    await callRaw("/api/v1/me", { headers: bearer(secret) }, { DB: countingDb });
    expect(queries.some((sql) => sql.includes("api_tokens"))).toBe(true);
  });

  it("user A's token with admin B's cookie acts as non-admin A; an admin's own token is not admin", async () => {
    const admin = await seedUser(env.DB, { id: "user_admin" });
    const adminCookie = await sessionCookie(admin);
    expect((await call("/api/v1/admin/overview", { headers: { Cookie: adminCookie } })).status).toBe(200);
    const a = await seedUser(env.DB);
    const { secret } = await createToken(a);
    // This admin session is due for renewal, but a token request must never touch or renew a browser session.
    const dueCookie = await sessionCookie(admin);
    const mixed = await callRaw("/api/v1/me", { headers: bearer(secret, { Cookie: dueCookie }) });
    expect(mixed.headers.getSetCookie()).toEqual([]);
    const me = MeResponseSchema.parse(await mixed.json());
    expect(me.user).toMatchObject({ id: a, isAdmin: false });
    // Sanity: the same cookie alone is renewed.
    const alone = await call("/api/v1/me", { headers: { Cookie: dueCookie } });
    expect(alone.headers.getSetCookie().length).toBe(1);

    const own = await createToken(admin);
    const adminMe = MeResponseSchema.parse(
      await (await callRaw("/api/v1/me", { headers: bearer(own.secret) })).json(),
    );
    expect(adminMe.user).toMatchObject({ id: admin, isAdmin: false });
    const overview = await callRaw("/api/v1/admin/overview", { headers: bearer(own.secret) });
    expect(await errorCode(overview)).toBe("FORBIDDEN");
  });
});

describe("token route allowlist and scopes", () => {
  it("denies everything outside the allowlist", async () => {
    const owner = await seedUser(env.DB);
    const { secret, token } = await createToken(owner);
    const trace = await seedTrace(env.DB, { ownerId: owner, createdAt: Date.now() });
    const json = { "Content-Type": "application/json" };
    for (const [method, path, headers] of [
      ["GET", `/api/v1/tokens?userId=${owner}`, {}],
      ["POST", "/api/v1/tokens", json],
      ["DELETE", `/api/v1/tokens/${token.id}?userId=${owner}`, {}],
      ["DELETE", `/api/v1/me?userId=${owner}`, {}],
      ["GET", "/api/auth/get-session", {}],
      ["POST", "/api/v1/device/code", json],
      ["POST", "/api/v1/device/token", json],
      ["POST", "/api/v1/device/approve", json],
      ["POST", "/api/v1/share/OgTokenNeverUsed000001/report", json],
      ["GET", "/s/OgTokenNeverUsed000001", {}],
      ["GET", `/api/v1/traces/${trace}/future-subroute`, {}],
      ["GET", "/api/v1/traces/", {}],
      ["HEAD", "/api/v1/traces", {}],
    ] as const) {
      const res = await callRaw(path, { method, headers: bearer(secret, headers) });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    // Still there: the denied DELETE /me and DELETE /tokens/:id did nothing.
    expect((await callRaw("/api/v1/me", { headers: bearer(secret) })).status).toBe(200);
  });

  it("a read-only token can read but not write", async () => {
    const owner = await seedUser(env.DB);
    const { secret, token } = await createToken(owner, ["traces:read"]);
    expect(token.scopes).toEqual(["traces:read"]);
    const trace = await seedTrace(env.DB, { ownerId: owner, createdAt: Date.now() });
    expect((await callRaw(`/api/v1/traces/${trace}`, { headers: bearer(secret) })).status).toBe(200);

    const up = await callRaw("/api/v1/uploads", await uploadInit(secret));
    const body = ApiErrorSchema.parse(await up.json());
    expect(body.error).toMatchObject({ code: "FORBIDDEN", details: { requiredScope: "traces:write" } });
    const del = await callRaw(`/api/v1/traces/${trace}`, { method: "DELETE", headers: bearer(secret) });
    expect(del.status).toBe(403);
  });

  it("a suspended owner's token is read-only, and token DELETE ignores X-Delete-Token", async () => {
    const owner = await seedUser(env.DB);
    const { secret } = await createToken(owner);

    const deleteToken = "anon-delete-token-0001";
    const anonTrace = await seedTrace(env.DB, {
      anonDeleteHash: await sha256Hex(deleteToken),
      createdAt: Date.now(),
    });
    const own = await seedTrace(env.DB, { ownerId: owner, createdAt: Date.now() });
    const shared = await seedTrace(env.DB, {
      ownerId: owner,
      createdAt: Date.now(),
      visibility: "unlisted_link",
      shareToken: "SuspendedOwnerShare001",
    });
    expect((await callRaw("/api/v1/share/SuspendedOwnerShare001")).status).toBe(200);
    const res = await callRaw(`/api/v1/traces/${anonTrace}`, {
      method: "DELETE",
      headers: bearer(secret, { [HEADERS.DELETE_TOKEN]: deleteToken }),
    });
    expect(res.status).toBe(404);

    await env.DB.prepare("UPDATE user_profiles SET status = 'suspended' WHERE user_id = ?1")
      .bind(owner)
      .run();
    expect((await callRaw("/api/v1/traces", { headers: bearer(secret) })).status).toBe(200);
    const up = await callRaw("/api/v1/uploads", await uploadInit(secret));
    expect(await errorCode(up)).toBe("ACCOUNT_SUSPENDED");
    // Public links pause while the owner is suspended, but the owner's token can still download the trace.
    expect((await callRaw("/api/v1/share/SuspendedOwnerShare001")).status).toBe(404);
    const ticket = await callRaw(`/api/v1/traces/${shared}/ticket`, {
      method: "POST",
      headers: bearer(secret),
    });
    expect(ticket.status).toBe(200);
    // Deleting is where the token is stricter than the browser: the cookie may still delete, the token may not.
    const tokenDelete = await callRaw(`/api/v1/traces/${own}`, { method: "DELETE", headers: bearer(secret) });
    expect(await errorCode(tokenDelete)).toBe("ACCOUNT_SUSPENDED");
    const cookie = await sessionCookie(owner);
    expect(
      (await call(`/api/v1/traces/${own}`, { method: "DELETE", headers: { Cookie: cookie } })).status,
    ).toBe(204);
    // A suspended user can still see and revoke tokens, but not create one.
    const listed = ListApiTokensResponseSchema.parse(
      await (await call(`/api/v1/tokens?userId=${owner}`, { headers: { Cookie: cookie } })).json(),
    );
    const create = await call("/api/v1/tokens", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ userId: owner, name: "x", scopes: ["traces:read"] }),
    });
    expect(await errorCode(create)).toBe("ACCOUNT_SUSPENDED");
    const revoke = await call(`/api/v1/tokens/${listed.items[0]?.id}?userId=${owner}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(revoke.status).toBe(204);
  });
});

describe("token management", () => {
  it("enforces the cap, hides other users' tokens, and account deletion revokes tokens", async () => {
    const owner = await seedUser(env.DB);
    const cookie = await sessionCookie(owner);
    const first = await createToken(owner);
    for (let i = 0; i < 9; i++) await createToken(owner, ["traces:read"]);
    const eleventh = await call("/api/v1/tokens", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ userId: owner, name: "one too many", scopes: ["traces:read"] }),
    });
    const body = ApiErrorSchema.parse(await eleventh.json());
    expect(body.error).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { limit: "tokens", used: 10, max: 10 },
    });

    const otherId = await seedUser(env.DB);
    const other = await sessionCookie(otherId);
    // A page still showing `owner` while the session is `other` must not create, list or delete for `other`.
    const asOther = { Cookie: other };
    const theirs = await createToken(otherId);
    const stale = [
      await call("/api/v1/tokens", {
        method: "POST",
        headers: { ...asOther, "Content-Type": "application/json" },
        body: JSON.stringify({ userId: owner, name: "stale tab", scopes: ["traces:write"] }),
      }),
      await call(`/api/v1/tokens?userId=${owner}`, { headers: asOther }),
      await call("/api/v1/tokens", { headers: asOther }),
      await call(`/api/v1/tokens/${theirs.token.id}?userId=${owner}`, { method: "DELETE", headers: asOther }),
    ];
    for (const res of stale) {
      expect(ApiErrorSchema.parse(await res.json()).error).toMatchObject({
        code: "FORBIDDEN",
        details: { reason: "account_mismatch" },
      });
    }
    const still = await call(`/api/v1/tokens?userId=${otherId}`, { headers: asOther });
    expect(ListApiTokensResponseSchema.parse(await still.json()).items.map((t) => t.id)).toEqual([
      theirs.token.id,
    ]);
    // With the right account named, someone else's token id is simply not found.
    const foreign = await call(`/api/v1/tokens/${first.token.id}?userId=${otherId}`, {
      method: "DELETE",
      headers: asOther,
    });
    expect(foreign.status).toBe(404);
    const invalid = await call("/api/v1/tokens", {
      method: "POST",
      headers: { Cookie: other, "Content-Type": "application/json" },
      body: JSON.stringify({ userId: otherId, name: "x", scopes: ["traces:read"], expiresInDays: 366 }),
    });
    expect(await errorCode(invalid)).toBe("VALIDATION_ERROR");

    const gone = await call(`/api/v1/me?userId=${owner}`, { method: "DELETE", headers: { Cookie: cookie } });
    expect(gone.status).toBe(204);
    expect((await callRaw("/api/v1/me", { headers: bearer(first.secret) })).status).toBe(401);
  });
});

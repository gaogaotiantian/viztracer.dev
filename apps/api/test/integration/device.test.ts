import { env } from "cloudflare:test";
import { createAuth } from "@vt/auth";
import {
  ApiErrorSchema,
  DeviceCodeResponseSchema,
  DeviceTokenResponseSchema,
  DeviceVerifyResponseSchema,
  ListApiTokensResponseSchema,
  MeResponseSchema,
} from "@vt/contracts";
import type { AppEnv } from "@vt/contracts/env";
import { createRepos } from "@vt/db";
import { seedUser } from "@vt/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import { APP_ORIGIN, call, callRaw, sessionCookie } from "./support";

const JSON_HEADERS = { "Content-Type": "application/json" };
const errorCode = async (res: Response) => ApiErrorSchema.parse(await res.json()).error.code;

/** The CLI: no Origin, no cookie. */
const cli = (path: string, body: unknown) =>
  callRaw(path, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });

async function start(scope?: string) {
  const res = await cli("/api/v1/device/code", scope ? { scope } : {});
  expect(res.status).toBe(200);
  return DeviceCodeResponseSchema.parse(await res.json());
}

const poll = async (deviceCode: string, name?: string) =>
  DeviceTokenResponseSchema.parse(
    await (await cli("/api/v1/device/token", name ? { deviceCode, name } : { deviceCode })).json(),
  );

/** The plugin enforces the polling interval with the real clock; tests rewind it instead of waiting. */
const allowNextPoll = () => env.DB.prepare("UPDATE device_codes SET last_polled_at = NULL").run();

/** The signed-in browser page (same-origin, cookie). */
const browser = (userId: string, cookie: string, action: "verify" | "approve" | "deny", userCode: string) =>
  call(`/api/v1/device/${action}`, {
    method: "POST",
    headers: { ...JSON_HEADERS, Cookie: cookie },
    body: JSON.stringify({ userId, userCode }),
  });

describe("CLI browser login (device flow)", () => {
  it("issues a scoped access token once the signed-in user approves, and never a session", async () => {
    const user = await seedUser(env.DB);
    const cookie = await sessionCookie(user);
    const grant = await start("traces:read");
    expect(grant).toMatchObject({ verificationUri: `${APP_ORIGIN}/device`, expiresIn: 600, interval: 5 });
    expect(grant.userCode).toMatch(/^[A-Z2-9]{8}$/);

    expect(await poll(grant.deviceCode)).toEqual({ status: "authorization_pending" });
    expect(await poll(grant.deviceCode)).toEqual({ status: "slow_down" });

    // The user types the code the way the CLI printed it.
    const typed = `${grant.userCode.slice(0, 4)}-${grant.userCode.slice(4)}`.toLowerCase();
    const verify = await browser(user, cookie, "verify", typed);
    expect(DeviceVerifyResponseSchema.parse(await verify.json())).toEqual({
      status: "pending",
      scope: "traces:read",
    });
    const approve = await browser(user, cookie, "approve", typed);
    expect(DeviceVerifyResponseSchema.parse(await approve.json()).status).toBe("approved");
    // A decision is final.
    expect((await browser(user, cookie, "deny", typed)).status).toBe(404);

    const sessionsBefore = await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first<{ n: number }>();
    await allowNextPoll();
    const done = await poll(grant.deviceCode, "work laptop");
    if (done.status !== "complete") throw new Error(`unexpected ${done.status}`);
    expect(done.token).toMatchObject({ name: "work laptop", scopes: ["traces:read"] });
    expect(done.secret).toMatch(/^vt_pat_/);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first()).toEqual(sessionsBefore);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM device_codes").first()).toEqual({ n: 0 });

    // The secret is an ordinary access token for the approving account, and the code cannot be used again.
    const me = await callRaw("/api/v1/me", { headers: { Authorization: `Bearer ${done.secret}` } });
    expect(MeResponseSchema.parse(await me.json())).toMatchObject({
      user: { id: user },
      token: { scopes: ["traces:read"] },
    });
    expect(await poll(grant.deviceCode)).toEqual({ status: "invalid_grant" });
    const listed = await call(`/api/v1/tokens?userId=${user}`, { headers: { Cookie: cookie } });
    expect(ListApiTokensResponseSchema.parse(await listed.json()).items.map((t) => t.name)).toEqual([
      "work laptop",
    ]);
  });

  it("denial, expiry and unknown codes end the login without a token", async () => {
    const user = await seedUser(env.DB);
    const cookie = await sessionCookie(user);

    const denied = await start();
    await browser(user, cookie, "verify", denied.userCode);
    expect((await browser(user, cookie, "deny", denied.userCode)).status).toBe(200);
    expect((await browser(user, cookie, "approve", denied.userCode)).status).toBe(404);
    expect(await poll(denied.deviceCode)).toEqual({ status: "access_denied" });

    const expired = await start();
    await browser(user, cookie, "verify", expired.userCode);
    await env.DB.prepare("UPDATE device_codes SET expires_at = 1").run();
    expect((await browser(user, cookie, "approve", expired.userCode)).status).toBe(404);
    expect(await poll(expired.deviceCode)).toEqual({ status: "expired_token" });

    expect(await poll("no-such-device-code")).toEqual({ status: "invalid_grant" });
    expect((await browser(user, cookie, "verify", "ZZZZZZZZ")).status).toBe(404);
    const tokens = await env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?1")
      .bind(user)
      .first();
    expect(tokens).toEqual({ n: 0 });
  });

  it("only the user who looked the code up can decide, and only for the account the page shows", async () => {
    const owner = await seedUser(env.DB);
    const other = await seedUser(env.DB);
    const ownerCookie = await sessionCookie(owner);
    const otherCookie = await sessionCookie(other);
    const grant = await start();
    expect((await browser(owner, ownerCookie, "verify", grant.userCode)).status).toBe(200);

    // Someone else who learns the code can neither see nor decide it.
    for (const action of ["verify", "approve", "deny"] as const) {
      expect((await browser(other, otherCookie, action, grant.userCode)).status).toBe(404);
    }
    // A stale tab still showing `owner` while the session is `other` is refused outright.
    const stale = await browser(owner, otherCookie, "approve", grant.userCode);
    expect(ApiErrorSchema.parse(await stale.json()).error.details).toMatchObject({
      reason: "account_mismatch",
    });
    // An approval for a code that nobody looked up first is impossible.
    const unclaimed = await start();
    expect((await browser(owner, ownerCookie, "approve", unclaimed.userCode)).status).toBe(404);

    // Suspended accounts cannot approve; a token is never minted for them.
    await env.DB.prepare("UPDATE user_profiles SET status = 'suspended' WHERE user_id = ?1")
      .bind(owner)
      .run();
    expect(await errorCode(await browser(owner, ownerCookie, "approve", grant.userCode))).toBe(
      "ACCOUNT_SUSPENDED",
    );
  });

  it("the CLI routes are anonymous only, and the plugin's own endpoints are not reachable", async () => {
    const user = await seedUser(env.DB);
    const cookie = await sessionCookie(user);
    const body = JSON.stringify({});
    // No Origin is accepted only without a cookie; a foreign Origin never is.
    const withCookie = await callRaw("/api/v1/device/code", {
      method: "POST",
      headers: { ...JSON_HEADERS, Cookie: cookie },
      body,
    });
    expect(await errorCode(withCookie)).toBe("INVALID_ORIGIN");
    const foreign = await callRaw("/api/v1/device/code", {
      method: "POST",
      headers: { ...JSON_HEADERS, Origin: "https://evil.example" },
      body,
    });
    expect(await errorCode(foreign)).toBe("INVALID_ORIGIN");
    // The exception is for those two routes only.
    const decide = await callRaw("/api/v1/device/approve", { method: "POST", headers: JSON_HEADERS, body });
    expect(await errorCode(decide)).toBe("INVALID_ORIGIN");

    for (const path of [
      "/api/auth/device/code",
      "/api/auth/device/token",
      "/api/auth/device/approve",
      "/api/auth/device/deny",
    ]) {
      const res = await call(path, { method: "POST", headers: JSON_HEADERS, body });
      expect(res.status, path).toBe(404);
    }
    expect((await call("/api/auth/device?user_code=ABCDEFGH")).status).toBe(404);
    expect(await errorCode(await cli("/api/v1/device/code", { scope: "admin" }))).toBe("VALIDATION_ERROR");
    // A misspelt field must not silently become a request for write access.
    expect(await errorCode(await cli("/api/v1/device/code", { scopes: ["traces:read"] }))).toBe(
      "VALIDATION_ERROR",
    );
  });

  it("concurrent decisions and concurrent polls each have exactly one winner", async () => {
    const user = await seedUser(env.DB);
    const cookie = await sessionCookie(user);
    const grant = await start();
    await browser(user, cookie, "verify", grant.userCode);
    const decisions = await Promise.all([
      browser(user, cookie, "approve", grant.userCode),
      browser(user, cookie, "deny", grant.userCode),
    ]);
    expect(decisions.map((r) => r.status).sort()).toEqual([200, 404]);
    const approved = decisions[0]?.status === 200;

    expect((await poll(grant.deviceCode)).status).toBe(approved ? "complete" : "access_denied");

    // Concurrent polls of an approved code: the token is issued exactly once.
    const raced = await start();
    await browser(user, cookie, "verify", raced.userCode);
    expect((await browser(user, cookie, "approve", raced.userCode)).status).toBe(200);
    const polls = await Promise.all([poll(raced.deviceCode), poll(raced.deviceCode), poll(raced.deviceCode)]);
    expect(polls.filter((p) => p.status === "complete")).toHaveLength(1);
    const tokens = await env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?1")
      .bind(user)
      .first();
    expect(tokens).toEqual({ n: approved ? 2 : 1 });
  });

  it("an account suspended after approving gets no token, and the plugin never issues a session", async () => {
    const user = await seedUser(env.DB);
    const cookie = await sessionCookie(user);
    const suspendedLater = await start();
    const sessionOnly = await start();
    for (const code of [suspendedLater, sessionOnly]) {
      await browser(user, cookie, "verify", code.userCode);
      expect((await browser(user, cookie, "approve", code.userCode)).status).toBe(200);
    }

    // Even called directly (its HTTP path is disabled as well), the plugin's own token endpoint refuses the code.
    const sessions = await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first<{ n: number }>();
    await expect(
      createAuth(env as unknown as AppEnv).api.deviceToken({
        body: {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: sessionOnly.deviceCode,
          client_id: "viztracer-cli",
        },
      }),
    ).rejects.toThrow();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first()).toEqual(sessions);

    await env.DB.prepare("UPDATE user_profiles SET status = 'suspended' WHERE user_id = ?1").bind(user).run();
    await allowNextPoll();
    const res = await cli("/api/v1/device/token", { deviceCode: suspendedLater.deviceCode });
    expect(await errorCode(res)).toBe("ACCOUNT_SUSPENDED");
    const tokens = await env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?1")
      .bind(user)
      .first();
    expect(tokens).toEqual({ n: 0 });
  });

  it("Better Auth's own logger never prints a failed query's bound parameters", async () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = Object.assign(new Error("Failed query: select ... params: session-token-value"), {
      name: "DrizzleQueryError",
      query: "select ...",
      params: ["session-token-value"],
      cause: new Error("D1_ERROR: boom"),
    });
    const log = createAuth(env as unknown as AppEnv).options.logger?.log;
    // Better Auth passes the exception as an argument, as the message itself, or as its message text.
    log?.("error", "INTERNAL_SERVER_ERROR", failed);
    log?.("error", failed as unknown as string);
    log?.("error", failed.message, { path: "/get-session" });
    const text = JSON.stringify(printed.mock.calls);
    expect(printed).toHaveBeenCalledTimes(3);
    expect(text).toContain("/get-session");
    printed.mockRestore();
    expect(text).toContain("D1_ERROR: boom");
    expect(text).not.toContain("session-token-value");
  });

  it("the cron job removes abandoned codes", async () => {
    const grant = await start();
    const { deviceCodes } = createRepos(env.DB);
    expect(await deviceCodes.deleteExpired(Date.now())).toBe(0);
    expect(await deviceCodes.deleteExpired(Date.now() + 601_000)).toBeGreaterThanOrEqual(1);
    expect(await poll(grant.deviceCode)).toEqual({ status: "invalid_grant" });
  });

  it("approval is refused at the token cap", async () => {
    const user = await seedUser(env.DB);
    const cookie = await sessionCookie(user);
    for (let i = 0; i < 10; i++) {
      const res = await call("/api/v1/tokens", {
        method: "POST",
        headers: { ...JSON_HEADERS, Cookie: cookie },
        body: JSON.stringify({ userId: user, name: `t${i}`, scopes: ["traces:read"] }),
      });
      expect(res.status).toBe(201);
    }
    const grant = await start();
    await browser(user, cookie, "verify", grant.userCode);
    expect(await errorCode(await browser(user, cookie, "approve", grant.userCode))).toBe("QUOTA_EXCEEDED");
  });
});

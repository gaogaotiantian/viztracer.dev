import { createAuth, SESSION_COOKIE_NAME } from "@vt/auth";
import { type MeResponse, TIER_LIMITS, utcDay } from "@vt/contracts";
import type { AppEnv, AppVariables } from "@vt/contracts/env";
import { Hono } from "hono";
import { getAuthUser, requireDisplayedAccount } from "../middleware/auth";

const R2_DELETE_CHUNK = 1000;

const CLEARED_SESSION_COOKIE = `${SESSION_COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;

export function createAuthRoutes() {
  const app = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

  app.all("/api/auth/*", (c) => {
    const { users, now } = c.var.services;
    return createAuth(c.env, { users, now }).handler(c.req.raw);
  });

  app.get("/api/v1/me", async (c) => {
    const { users, now } = c.var.services;
    const auth = c.var.auth;
    let body: MeResponse;
    if (auth.user) {
      const found = await users.getProfileWithUsage(auth.user.id, {
        utcDay: utcDay(now()),
        isAdmin: auth.isAdmin,
      });
      body = {
        user: auth.user,
        limits: TIER_LIMITS.free,
        usage: found?.usage ?? { usedBytes: 0, traceCount: 0, dailyUploadsUsed: 0 },
        token: auth.token,
      };
    } else {
      body = {
        user: null,
        limits: TIER_LIMITS.anonymous,
        usage: { usedBytes: 0, traceCount: 0, dailyUploadsUsed: 0 },
        token: null,
      };
    }
    c.header("Cache-Control", "private, no-store");
    return c.json(body);
  });

  // PLAN §13.2C. Intentionally not behind requireUser(): suspended / already-deleting users may (re)run deletion.
  app.delete("/api/v1/me", async (c) => {
    const user = getAuthUser(c);
    // `?userId=` is the account the page shows: a confirmation typed for one account must never delete another.
    requireDisplayedAccount(user, c.req.query("userId"));
    const { users, traces, obs, now } = c.var.services;

    const begun = await users.beginAccountDeletion(user.id, now());
    const toPurge = begun?.toPurge ?? [];
    for (let i = 0; i < toPurge.length; i += R2_DELETE_CHUNK) {
      const chunk = toPurge.slice(i, i + R2_DELETE_CHUNK);
      try {
        await c.env.TRACE_BUCKET.delete(chunk.map((t) => t.r2Key));
        await traces.markPurgedBatch(
          chunk.map((t) => t.id),
          now(),
        );
      } catch (err) {
        // Rows are already soft-deleted and ownerless; Cron retries the R2 purge.
        obs.log("error", "account_deletion_purge_failed", {
          requestId: c.var.requestId,
          count: chunk.length,
          error: err instanceof Error ? err.name : "unknown",
        });
      }
    }
    await users.finalizeAccountDeletion(user.id);

    c.header("Set-Cookie", CLEARED_SESSION_COOKIE);
    return c.body(null, 204);
  });

  return app;
}

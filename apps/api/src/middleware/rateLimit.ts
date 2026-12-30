import { ApiError, actorKeyForIp, actorKeyForUser } from "@vt/contracts";
import type { AppEnv, AppVariables } from "@vt/contracts/env";
import type { Context, MiddlewareHandler } from "hono";

type Env = { Bindings: AppEnv; Variables: AppVariables };
type Ctx = Context<Env>;

export type RateLimitBinding = "RL_API" | "RL_UPLOAD";

/**
 * Workers Rate Limiting binding middleware (PLAN §14.2 "Limit" column).
 *
 * Each binding is one namespace with ONE fixed `limit`/`period` (configured in `apps/api/wrangler.jsonc`), counted per
 * distinct `${scope}:${key}`. Over the limit → `429 RATE_LIMITED` (+ `Retry-After`) and a `rate_limited` analytics
 * event. FAIL-OPEN: a missing binding or a binding that throws never blocks traffic. Routes use `limit(scope)` with
 * the central {@link RATE_LIMIT_POLICY} table below; prefer that over calling `rateLimit` directly.
 */
export function rateLimit(opts: {
  binding: RateLimitBinding;
  key: (c: Ctx) => string;
  scope: string;
}): MiddlewareHandler<Env> {
  return async (c, next) => {
    let allowed = true;
    try {
      const limiter: RateLimit | undefined = c.env[opts.binding];
      if (limiter) allowed = (await limiter.limit({ key: `${opts.scope}:${opts.key(c)}` })).success;
    } catch {
      allowed = true; // fail-open
    }
    if (!allowed) {
      const s = c.get("services");
      s?.obs.track({
        type: "rate_limited",
        actorHash: c.get("auth")?.ipPrefixHash ?? "",
        detail: opts.scope,
      });
      c.header("Retry-After", "60");
      throw new ApiError("RATE_LIMITED", "Too many requests", { scope: opts.scope });
    }
    await next();
  };
}

/** Key by the salted IPv6 /64 (IPv4 /32) prefix hash. */
export const ipKey = (c: Ctx): string => c.var.auth.ipPrefixHash;
/** Key by user id, falling back to the IP hash for anonymous callers. */
export const userKey = (c: Ctx): string => c.var.auth.user?.id ?? c.var.auth.ipPrefixHash;
/** Key by actor (`u:<id>` registered, `ip:<hash>` anonymous); matches `traces.actor_key`. */
export const actorKey = (c: Ctx): string =>
  c.var.auth.user ? actorKeyForUser(c.var.auth.user.id) : actorKeyForIp(c.var.auth.ipPrefixHash);

/**
 * The ONE place that maps each route scope to a namespace binding and a key. To retune limits:
 * - change a namespace's numbers → `ratelimits[].simple` in `apps/api/wrangler.jsonc` (per env), no code change;
 * - move a scope to another namespace → edit its row here;
 * - give a scope its own exact limit → add a namespace in wrangler.jsonc, add the binding name to `AppEnv`
 *   (`packages/contracts/src/env.ts`) and `RateLimitBinding`, then point the row at it.
 *
 * Effective limits with the v1.0 namespaces (RL_API 60/60 s, RL_UPLOAD 10/60 s) vs PLAN §14.2: auth, traces:write,
 * traces:delete and admin are 60/min (plan 30), me:delete is 10/min (plan 5), og is 60/min (plan 120); the rest match.
 * The hourly abuse-report cap and the daily upload caps are enforced exactly by D1 counters regardless.
 */
export const RATE_LIMIT_POLICY = {
  auth: { binding: "RL_API", key: ipKey },
  // Every request carrying `Authorization`, counted per IP prefix before the token lookup (PLAN §14.5).
  "token:auth": { binding: "RL_API", key: ipKey },
  "tokens:read": { binding: "RL_API", key: userKey },
  "tokens:write": { binding: "RL_UPLOAD", key: userKey },
  // CLI browser login (PLAN §14.6): the CLI side is anonymous (per IP), the browser side is per user.
  "device:code": { binding: "RL_UPLOAD", key: ipKey },
  "device:poll": { binding: "RL_API", key: ipKey },
  "device:verify": { binding: "RL_UPLOAD", key: userKey },
  "device:decide": { binding: "RL_UPLOAD", key: userKey },
  // GitHub is the only caller; this bounds replays of a captured delivery (PLAN §14.7).
  "webhook:sponsors": { binding: "RL_API", key: ipKey },
  me: { binding: "RL_API", key: ipKey },
  "me:delete": { binding: "RL_UPLOAD", key: userKey },
  "entitlements:refresh": { binding: "RL_UPLOAD", key: userKey },
  upload: { binding: "RL_UPLOAD", key: actorKey },
  "traces:read": { binding: "RL_API", key: userKey },
  "traces:write": { binding: "RL_API", key: userKey },
  "traces:delete": { binding: "RL_API", key: actorKey },
  "share:rotate": { binding: "RL_UPLOAD", key: userKey },
  "share:read": { binding: "RL_API", key: ipKey },
  "share:report": { binding: "RL_UPLOAD", key: ipKey },
  og: { binding: "RL_API", key: ipKey },
  admin: { binding: "RL_API", key: userKey },
  "admin:guardrail": { binding: "RL_UPLOAD", key: userKey },
} as const satisfies Record<string, { binding: RateLimitBinding; key: (c: Ctx) => string }>;

export type RateLimitScope = keyof typeof RATE_LIMIT_POLICY;

/** Rate-limit middleware for a scope from {@link RATE_LIMIT_POLICY}. */
export function limit(scope: RateLimitScope): MiddlewareHandler<Env> {
  const policy = RATE_LIMIT_POLICY[scope];
  return rateLimit({ binding: policy.binding, key: policy.key, scope });
}

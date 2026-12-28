import { computeIpPrefixHash, isSessionCookie, resolveAuthContext } from "@vt/auth";
import {
  ApiError,
  type ApiTokenScope,
  ShareTokenSchema,
  TraceIdSchema,
  type UserProfile,
} from "@vt/contracts";
import type { AppEnv, AppVariables } from "@vt/contracts/env";
import type { Context, MiddlewareHandler } from "hono";
import { limit } from "./rateLimit";

type Env = { Bindings: AppEnv; Variables: AppVariables };

/**
 * Sets `c.var.auth` for every request and renews the session cookie of active users. Requires `c.var.services` (set
 * earlier by the app wiring).
 *
 * A request with an `Authorization` header is a Personal Access Token request (PLAN §14.5). It is rate-limited per IP
 * prefix BEFORE the token is looked up, so junk or guessed tokens cannot drive unbounded D1 reads; the limiter keys on
 * `c.var.auth.ipPrefixHash`, so an anonymous context carrying the hash is installed first.
 */
export function authContext(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const { users, apiTokens, now } = c.var.services;
    const request = c.req.raw;
    let ipPrefixHash: string | undefined;
    if (request.headers.has("Authorization")) {
      ipPrefixHash = await computeIpPrefixHash(
        request.headers.get("CF-Connecting-IP"),
        c.env.IP_HASH_SALT,
        now(),
      );
      c.set("auth", { user: null, sessionId: null, ipPrefixHash, isAdmin: false, token: null });
      await limit("token:auth")(c, async () => {});
    }
    const { auth, renewedCookie } = await resolveAuthContext({
      request,
      env: c.env,
      users,
      apiTokens,
      now,
      ...(ipPrefixHash === undefined ? {} : { ipPrefixHash }),
    });
    c.set("auth", auth);
    await next();
    // Signing in, signing out and deleting the account set this cookie themselves; never override that.
    if (renewedCookie && !c.res.headers.getSetCookie().some(isSessionCookie)) {
      c.res.headers.append("Set-Cookie", renewedCookie);
    }
  };
}

type Segment = string | { safeParse(value: string): { success: boolean } };

interface TokenRoute {
  method: string;
  path: readonly Segment[];
  /** `null` = any valid token. `traces:write` rows also require an active account. */
  scope: ApiTokenScope | null;
}

const V1 = ["api", "v1"] as const;

/**
 * The ONLY requests a Personal Access Token may make (PLAN §14.5). Default deny: a route missing here, including any
 * future sub-route, is closed to tokens. Matching is exact (method + every path segment; ids are validated).
 */
export const TOKEN_ROUTE_POLICY: readonly TokenRoute[] = [
  { method: "GET", path: [...V1, "me"], scope: null },
  { method: "GET", path: [...V1, "share", ShareTokenSchema], scope: null },
  { method: "GET", path: [...V1, "traces"], scope: "traces:read" },
  { method: "GET", path: [...V1, "traces", TraceIdSchema], scope: "traces:read" },
  { method: "POST", path: [...V1, "traces", TraceIdSchema, "ticket"], scope: "traces:read" },
  { method: "PUT", path: [...V1, "uploads"], scope: "traces:write" },
  { method: "PATCH", path: [...V1, "traces", TraceIdSchema], scope: "traces:write" },
  { method: "POST", path: [...V1, "traces", TraceIdSchema, "share", "rotate"], scope: "traces:write" },
  { method: "DELETE", path: [...V1, "traces", TraceIdSchema], scope: "traces:write" },
];

function matchTokenRoute(method: string, pathname: string): TokenRoute | null {
  const parts = pathname.split("/").slice(1);
  for (const route of TOKEN_ROUTE_POLICY) {
    if (route.method !== method || route.path.length !== parts.length) continue;
    const matches = route.path.every((seg, i) => {
      const part = parts[i] ?? "";
      return typeof seg === "string" ? seg === part : seg.safeParse(part).success;
    });
    if (matches) return route;
  }
  return null;
}

/**
 * Restricts token-authenticated requests to {@link TOKEN_ROUTE_POLICY}; cookie and anonymous requests pass through.
 * Mount on `*` right after {@link authContext}.
 */
export function tokenAccessGuard(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const { token, user } = c.var.auth;
    if (!token) return next();
    const route = matchTokenRoute(c.req.method.toUpperCase(), new URL(c.req.url).pathname);
    if (!route) throw new ApiError("FORBIDDEN", "Access tokens cannot be used for this request");
    if (route.scope !== null && !token.scopes.includes(route.scope)) {
      throw new ApiError("FORBIDDEN", `This access token lacks the ${route.scope} scope`, {
        requiredScope: route.scope,
      });
    }
    if (route.scope === "traces:write" && user?.status !== "active") {
      throw new ApiError("ACCOUNT_SUSPENDED", "Account is suspended");
    }
    await next();
  };
}

/** 401 anonymous, 403 ACCOUNT_SUSPENDED, 409 ACCOUNT_DELETING. */
export function requireUser(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const user = c.var.auth.user;
    if (!user) throw new ApiError("UNAUTHORIZED", "Sign in required");
    if (user.status === "suspended") throw new ApiError("ACCOUNT_SUSPENDED", "Account suspended");
    if (user.status === "deleting") throw new ApiError("ACCOUNT_DELETING", "Account is being deleted");
    await next();
  };
}

/** 401 anonymous, 403 FORBIDDEN unless the user id is in `ADMIN_USER_IDS`. */
export function requireAdmin(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const auth = c.var.auth;
    if (!auth.user) throw new ApiError("UNAUTHORIZED", "Sign in required");
    if (!auth.isAdmin) throw new ApiError("FORBIDDEN", "Admin only");
    await next();
  };
}

/** The authenticated user; throws 401 if none (so it is safe behind or without `requireUser()`). */
export function getAuthUser(c: Context<Env>): UserProfile {
  const user = c.var.auth.user;
  if (!user) throw new ApiError("UNAUTHORIZED", "Sign in required");
  return user;
}

/**
 * Account-level browser requests (token management, account deletion) name the account the page is showing. If the
 * session now belongs to another account (signed in as someone else in another tab), the request is refused, so a stale
 * page never acts on an account it is not displaying.
 */
export function requireDisplayedAccount(user: UserProfile, displayed: string | undefined): void {
  if (displayed !== user.id) {
    throw new ApiError("FORBIDDEN", "You are signed in as a different account", {
      reason: "account_mismatch",
    });
  }
}

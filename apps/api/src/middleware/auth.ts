import { isSessionCookie, resolveAuthContext } from "@vt/auth";
import { ApiError, type UserProfile } from "@vt/contracts";
import type { AppEnv, AppVariables } from "@vt/contracts/env";
import type { Context, MiddlewareHandler } from "hono";

type Env = { Bindings: AppEnv; Variables: AppVariables };

/**
 * Sets `c.var.auth` for every request and renews the session cookie of active users. Requires `c.var.services` (set
 * earlier by the app wiring).
 */
export function authContext(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const { users, now } = c.var.services;
    const { auth, renewedCookie } = await resolveAuthContext({ request: c.req.raw, env: c.env, users, now });
    c.set("auth", auth);
    await next();
    // Signing in, signing out and deleting the account set this cookie themselves; never override that.
    if (renewedCookie && !c.res.headers.getSetCookie().some(isSessionCookie)) {
      c.res.headers.append("Set-Cookie", renewedCookie);
    }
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

import { ApiError, apiPaths } from "@vt/contracts";
import type { AppEnv, AppVariables } from "@vt/contracts/env";
import type { MiddlewareHandler } from "hono";

type Env = { Bindings: AppEnv; Variables: AppVariables };

/** App-origin CSP (PLAN §14.1). Must stay identical to the Vite-generated `apps/web/dist/_headers`. */
export function appCsp(viewerOrigin: string): string {
  return [
    "default-src 'self'",
    "script-src 'self' https://challenges.cloudflare.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    `frame-src ${viewerOrigin} https://challenges.cloudflare.com`,
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ");
}

export function appSecurityHeaders(viewerOrigin: string): Record<string, string> {
  return {
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": appCsp(viewerOrigin),
  };
}

/**
 * Adds the app security headers to every Worker response, and `private, no-store` to every API response (unless a
 * route already set its own value).
 */
export function securityHeaders(): MiddlewareHandler<Env> {
  return async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(appSecurityHeaders(c.env.VIEWER_ORIGIN))) {
      if (!c.res.headers.has(k)) c.res.headers.set(k, v);
    }
    if (c.req.path.startsWith("/api/") && !c.res.headers.has("Cache-Control")) {
      c.res.headers.set("Cache-Control", "private, no-store");
    }
  };
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const NO_ORIGIN_ROUTES: ReadonlySet<string> = new Set([
  apiPaths.deviceCode(),
  apiPaths.deviceToken(),
  apiPaths.githubSponsorsWebhook(),
]);

/**
 * Strict CSRF guard for every mutating `/api/v1/*` request (PLAN §14.1):
 * 1. `Origin` must equal `APP_ORIGIN` exactly (blocks same-site `viewer.<domain>` POSTs, even body-less ones).
 *    Only a request authenticated by a Personal Access Token may omit `Origin` (PLAN §14.5): the token is not an
 *    ambient credential, and a browser cannot attach `Authorization` cross-origin (the API answers no CORS preflight).
 *    A present, foreign `Origin` is rejected even with a token. Must therefore run after `authContext()`.
 * 2. Requests carrying a body must use `application/json`, except `PUT /api/v1/uploads` which must be
 *    `application/gzip`. Body-less DELETE / POST (e.g. share/rotate) need no Content-Type.
 */
export function csrfGuard(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (!MUTATING.has(method)) return next();
    const origin = c.req.header("Origin");
    const path = new URL(c.req.url).pathname;
    const tokenWithoutOrigin = origin === undefined && c.var.auth.token !== null;
    // CLI browser login (PLAN §14.6): a CLI has no Origin and no credentials yet. The GitHub Sponsors webhook
    // (PLAN §14.7) authenticates by its signature. Only these exact routes, and only when the request carries no
    // cookie at all, so a browser can never be made to send one cross-site.
    const noOriginRoute =
      origin === undefined &&
      method === "POST" &&
      NO_ORIGIN_ROUTES.has(path) &&
      c.req.header("Cookie") === undefined;
    if (origin !== c.env.APP_ORIGIN && !tokenWithoutOrigin && !noOriginRoute) {
      throw new ApiError("INVALID_ORIGIN", "Cross-origin request rejected");
    }
    const contentType = (c.req.header("Content-Type") ?? "").toLowerCase();
    if (method === "PUT" && path === "/api/v1/uploads") {
      if (contentType.split(";")[0]?.trim() !== "application/gzip") {
        throw new ApiError("VALIDATION_ERROR", "Content-Type must be application/gzip");
      }
      return next();
    }
    const hasBody = c.req.raw.body !== null && c.req.header("Content-Length") !== "0";
    if (hasBody && !contentType.startsWith("application/json")) {
      throw new ApiError("VALIDATION_ERROR", "Content-Type must be application/json");
    }
    return next();
  };
}

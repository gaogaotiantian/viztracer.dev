import { ApiError, HEADERS, toErrorBody } from "@vt/contracts";
import type { AppEnv, AppVariables } from "@vt/contracts/env";
import type { Context, ErrorHandler, MiddlewareHandler, NotFoundHandler } from "hono";

type Env = { Bindings: AppEnv; Variables: AppVariables };

const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

/** Assigns `c.var.requestId` (reusing Cloudflare's `cf-ray` when present) and echoes it in `X-Request-Id`. */
export function requestId(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const ray = c.req.header("cf-ray");
    const id = ray && REQUEST_ID_RE.test(ray) ? ray : crypto.randomUUID();
    c.set("requestId", id);
    await next();
    c.header(HEADERS.REQUEST_ID, id);
  };
}

function idOf(c: Context<Env>): string {
  return c.get("requestId") ?? "unknown";
}

/** Canonical error handler: `ApiError` → typed envelope; anything else → 500 INTERNAL_ERROR (details never leaked). */
export const errorHandler: ErrorHandler<Env> = (err, c) => {
  const rid = idOf(c);
  c.header(HEADERS.REQUEST_ID, rid);
  if (err instanceof ApiError) {
    return c.json(toErrorBody(err.code, err.message, rid, err.details), err.status as 400);
  }
  const obs = c.get("services")?.obs;
  obs?.log("error", "unhandled_error", {
    requestId: rid,
    // The decoded path the router matched: `/sh%61re/<token>` in the raw URL would slip past log redaction.
    path: c.req.path.replace(/^\/s\/[^/]+/, "/s/[redacted]"),
    error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
  });
  obs?.track({ type: "error_5xx", detail: err instanceof Error ? err.name : "unknown" });
  return c.json(toErrorBody("INTERNAL_ERROR", "Internal error", rid), 500);
};

export const notFoundHandler: NotFoundHandler<Env> = (c) =>
  c.json(toErrorBody("NOT_FOUND", "Not found", idOf(c)), 404);

import { env } from "cloudflare:workers";
import type { AuthContext } from "@vt/contracts/env";
import { adminAuth, anonymousAuth, userAuth } from "@vt/test-fixtures";
import { createAdminRoutes } from "../../src/routes/admin";
import { createOgRoutes } from "../../src/routes/og";
import { createShareRoutes } from "../../src/routes/share";
import { createTraceRoutes } from "../../src/routes/traces";
import type { ApiApp, TestAppOptions } from "../harness";
import { makeTestApp } from "../harness";

export const ADMIN_ID = "user_admin"; // matches ADMIN_USER_IDS in wrangler.test.jsonc

/** `X-Test-User: <id>` selects the caller: `user_admin` → admin, anything else → registered, absent → anonymous. */
export function authFromHeader(req: Request): AuthContext {
  const id = req.headers.get("X-Test-User");
  if (!id) return anonymousAuth({ ipPrefixHash: req.headers.get("X-Test-Ip") ?? "ip-default" });
  return id === ADMIN_ID ? adminAuth({ id }) : userAuth({ id, email: `${id}@example.test` });
}

export const as = (id: string, init: RequestInit = {}): RequestInit => {
  const headers = new Headers(init.headers);
  headers.set("X-Test-User", id);
  return { ...init, headers };
};

export const jsonInit = (method: string, body: unknown, id?: string): RequestInit => {
  const init: RequestInit = {
    method,
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  };
  return id ? as(id, init) : init;
};

export function makeCoreApp(services?: TestAppOptions["services"]) {
  return makeTestApp(
    (app: ApiApp) => {
      app.route("/", createTraceRoutes());
      app.route("/", createShareRoutes());
      app.route("/", createOgRoutes());
      app.route("/", createAdminRoutes());
    },
    { auth: authFromHeader, ...(services ? { services } : {}) },
  );
}

export const db = (): D1Database => env.DB;
export const bucket = (): R2Bucket => env.TRACE_BUCKET;

/** Unique, schema-valid trace id per (file prefix, n). */
export const traceId = (prefix: string, n: number): string =>
  `tr_${prefix}${String(n).padStart(6, "0")}ABCDEFGHJK`;

export async function put(key: string, body = "blob"): Promise<void> {
  await env.TRACE_BUCKET.put(key, body);
}
export const exists = async (key: string): Promise<boolean> => (await env.TRACE_BUCKET.head(key)) !== null;

export async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function rows<T>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results;
}

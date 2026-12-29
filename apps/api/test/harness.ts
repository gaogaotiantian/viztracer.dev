// Shared API test harness (owned by the supervisor/S1.5). Builds a Hono app with the real request-id, error,
// security and CSRF middleware plus injectable services, so each module can test its route factory in isolation.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  base64UrlDecode,
  base64UrlEncode,
  type GuardrailService,
  type GuardrailStatus,
  type TicketPayload,
  TicketPayloadSchema,
  type TicketService,
  utf8Encode,
} from "@vt/contracts";
import type { AppEnv, AppServices, AppVariables, AuthContext } from "@vt/contracts/env";
import { createRepos } from "@vt/db";
import { alwaysTrueTurnstile, anonymousAuth, createRecordingSink, fixedClock } from "@vt/test-fixtures";
import { Hono } from "hono";
import { errorHandler, notFoundHandler, requestId } from "../src/middleware/requestId";
import { csrfGuard, securityHeaders } from "../src/middleware/security";

export type ApiHonoEnv = { Bindings: AppEnv; Variables: AppVariables };
export type ApiApp = Hono<ApiHonoEnv>;

export const APP_ORIGIN = "https://app.test";
export const VIEWER_ORIGIN = "https://viewer.app.test";

/** Unsigned, test-only ticket service: `t.<b64url(JSON)>`. Use the real M2 TicketService where signing matters. */
export function fakeTicketService(now: () => number = Date.now): TicketService {
  return {
    async sign(payload) {
      return `t.${base64UrlEncode(utf8Encode(JSON.stringify({ v: 1, ...payload })))}`;
    },
    async verify(token, expectedAct, nowSec) {
      if (!token.startsWith("t.")) return null;
      try {
        const json = new TextDecoder().decode(base64UrlDecode(token.slice(2)));
        const parsed = TicketPayloadSchema.safeParse(JSON.parse(json));
        if (!parsed.success) return null;
        const p: TicketPayload = parsed.data;
        const t = nowSec ?? Math.floor(now() / 1000);
        return p.act === expectedAct && p.exp > t ? p : null;
      } catch {
        return null;
      }
    },
  };
}

export function stubGuardrail(blocked = false): GuardrailService & { blocked: boolean } {
  const status = (): GuardrailStatus => ({
    mode: "auto",
    tripped: g.blocked,
    maxStorageGb: 100,
    maxDailyUploads: 2000,
    storageBytes: 0,
    dailyUploads: 0,
    paidStorageBytes: 0,
  });
  const g = {
    blocked,
    // `blocked` stands for tripped thresholds, which never apply to a paid upload.
    async isUploadBlocked(opts: { paid?: boolean } = {}) {
      return g.blocked && !opts.paid;
    },
    async getStatus() {
      return status();
    },
    async update() {
      return status();
    },
  };
  return g;
}

export interface TestAppOptions {
  /** Fixed auth context, or a function deriving it per request. Omit when the module installs its own auth middleware. */
  auth?: AuthContext | ((req: Request) => AuthContext);
  services?: Partial<AppServices>;
}

export interface TestApp {
  app: ApiApp;
  services: AppServices;
  sink: ReturnType<typeof createRecordingSink>;
  clock: ReturnType<typeof fixedClock>;
  /** `path` is relative to APP_ORIGIN. Mutating requests get `Origin: APP_ORIGIN` unless `init.headers` sets one. */
  request(path: string, init?: RequestInit, envOverride?: Partial<AppEnv>): Promise<Response>;
}

export function makeTestApp(mount: (app: ApiApp) => void, opts: TestAppOptions = {}): TestApp {
  const sink = createRecordingSink();
  const clock = fixedClock();
  const repos = createRepos(env.DB);
  const services: AppServices = {
    ...repos,
    tickets: fakeTicketService(clock),
    obs: sink,
    turnstile: alwaysTrueTurnstile(),
    guardrail: stubGuardrail(false),
    now: clock,
    ...opts.services,
  };
  const app: ApiApp = new Hono<ApiHonoEnv>();
  app.use("*", requestId());
  app.use("*", securityHeaders());
  app.use("*", async (c, next) => {
    c.set("services", services);
    if (opts.auth) c.set("auth", typeof opts.auth === "function" ? opts.auth(c.req.raw) : opts.auth);
    else if (!c.get("auth")) c.set("auth", anonymousAuth());
    await next();
  });
  app.use("/api/v1/*", csrfGuard());
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  mount(app);

  return {
    app,
    services,
    sink,
    clock,
    async request(path, init = {}, envOverride = {}) {
      const headers = new Headers(init.headers);
      const method = (init.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD" && !headers.has("Origin")) headers.set("Origin", APP_ORIGIN);
      const req = new Request(new URL(path, APP_ORIGIN), { ...init, headers });
      const ctx = createExecutionContext();
      const res = await app.fetch(req, { ...env, ...envOverride } as AppEnv, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    },
  };
}

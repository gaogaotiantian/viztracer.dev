import { createTurnstileVerifier } from "@vt/auth";
import type { TicketService } from "@vt/contracts";
import type { AppEnv, AppServices, AppVariables } from "@vt/contracts/env";
import { createRepos } from "@vt/db";
import { createAnalyticsSink, createGuardrailService, createLogger } from "@vt/observability";
import { createTicketService } from "@vt/storage";
import { Hono } from "hono";
import { runReconcile } from "./jobs/cron-reconcile";
import { authContext, tokenAccessGuard } from "./middleware/auth";
import { limit } from "./middleware/rateLimit";
import { errorHandler, notFoundHandler, requestId } from "./middleware/requestId";
import { csrfGuard, securityHeaders } from "./middleware/security";
import { createAdminRoutes } from "./routes/admin";
import { createAuthRoutes } from "./routes/auth";
import { createDeviceRoutes } from "./routes/device";
import { createEntitlementRoutes } from "./routes/entitlements";
import { createOgRoutes } from "./routes/og";
import { createShareRoutes } from "./routes/share";
import { createTokenRoutes } from "./routes/tokens";
import { createTraceRoutes } from "./routes/traces";
import { createUploadRoutes } from "./routes/uploads";

type ApiEnv = { Bindings: AppEnv; Variables: AppVariables };

const ticketServices = new Map<string, TicketService>();

function ticketsFor(keys: string): TicketService {
  let service = ticketServices.get(keys);
  if (!service) {
    service = createTicketService(keys);
    ticketServices.set(keys, service);
  }
  return service;
}

function createServices(env: AppEnv, requestId?: string): AppServices {
  const repos = createRepos(env.DB);
  const logger = createLogger({ base: { service: "api", ...(requestId ? { requestId } : {}) } });
  return {
    ...repos,
    tickets: ticketsFor(env.TICKET_HMAC_KEYS),
    obs: createAnalyticsSink({ dataset: env.ANALYTICS, logger }),
    turnstile: createTurnstileVerifier(env.TURNSTILE_SECRET_KEY),
    guardrail: createGuardrailService({
      traces: repos.traces,
      moderation: repos.moderation,
      env,
      now: Date.now,
    }),
    now: Date.now,
  };
}

/** Build the production Hono app without starting a Worker, so wiring is directly testable. */
export function createApp(): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();

  app.use("*", requestId());
  app.use("*", securityHeaders());
  app.use("*", async (c, next) => {
    c.set("services", createServices(c.env, c.var.requestId));
    await next();
  });
  app.use("*", authContext());
  // Personal Access Tokens only reach an explicit route allowlist; csrfGuard relies on c.var.auth (PLAN §14.5).
  app.use("*", tokenAccessGuard());
  app.use("/api/v1/*", csrfGuard());

  app.use("/api/auth/*", limit("auth"));
  app.use("/api/v1/me", async (c, next) => {
    if (c.req.method === "GET") {
      return limit("me")(c, next);
    }
    if (c.req.method === "DELETE") {
      return limit("me:delete")(c, next);
    }
    return next();
  });
  app.use("/api/v1/uploads", async (c, next) => {
    if (c.req.method === "PUT") {
      return limit("upload")(c, next);
    }
    return next();
  });

  app.route("/", createAuthRoutes());
  app.route("/", createTokenRoutes());
  app.route("/", createDeviceRoutes());
  app.route("/", createEntitlementRoutes());
  app.route("/", createUploadRoutes());
  app.route("/", createTraceRoutes());
  app.route("/", createShareRoutes());
  app.route("/", createOgRoutes());
  app.route("/", createAdminRoutes());

  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  return app;
}

const app = createApp();

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    return await app.fetch(request, env, ctx);
  },
  scheduled(_controller: ScheduledController, env: AppEnv, ctx: ExecutionContext): void {
    const services = createServices(env);
    ctx.waitUntil(
      runReconcile(env, {
        traces: services.traces,
        moderation: services.moderation,
        deviceCodes: services.deviceCodes,
        entitlements: services.entitlements,
        obs: services.obs,
        now: services.now,
      }),
    );
  },
};

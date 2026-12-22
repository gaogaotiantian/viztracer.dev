import {
  ApiError,
  buildDownloadUrl,
  buildViewUrl,
  CreateReportRequestSchema,
  type CreateReportResponse,
  type PublicShareResponse,
  ShareTokenSchema,
  toPublicTraceMeta,
  utcHour,
} from "@vt/contracts";
import { Hono } from "hono";
import { limit } from "../middleware/rateLimit";
import { type CoreEnv, mintTickets, parseJsonBody, parseOr404 } from "./core-util";

/** Max abuse reports per IPv6 /64 (IPv4 /32) per UTC hour, enforced atomically in D1. */
export const REPORTS_PER_HOUR = 5;

/**
 * Public share-link API (PLAN §14.2). Unknown, revoked, expired, private and quarantined tokens are all the same 404.
 * No DB writes on GET: `trace_viewed` is tracked by the viewer worker when the ticket is actually used.
 */
export function createShareRoutes(): Hono<CoreEnv> {
  const app = new Hono<CoreEnv>();

  app.use("/api/v1/share/*", async (c, next) => {
    await next();
    c.res.headers.set("Referrer-Policy", "no-referrer");
    c.res.headers.set("X-Robots-Tag", "noindex, nofollow");
    c.res.headers.set("Cache-Control", "no-store");
  });

  app.get("/api/v1/share/:shareToken", limit("share:read"), async (c) => {
    const token = parseOr404(ShareTokenSchema, c.req.param("shareToken"));
    const { traces, now } = c.var.services;
    const rec = await traces.findPublicByShareToken(token, now());
    if (!rec) throw new ApiError("NOT_FOUND", "Share link not found");
    const { viewTicket, downloadTicket, exp } = await mintTickets(c, rec);
    const body: PublicShareResponse = {
      trace: toPublicTraceMeta(rec),
      viewUrl: buildViewUrl(c.env.VIEWER_ORIGIN, viewTicket),
      downloadUrl: buildDownloadUrl(c.env.VIEWER_ORIGIN, downloadTicket),
      expiresAt: exp * 1000,
    };
    return c.json(body);
  });

  app.post("/api/v1/share/:shareToken/report", limit("share:report"), async (c) => {
    const token = parseOr404(ShareTokenSchema, c.req.param("shareToken"));
    const input = await parseJsonBody(c, CreateReportRequestSchema);
    const { traces, moderation, turnstile, now } = c.var.services;
    const rec = await traces.findPublicByShareToken(token, now());
    if (!rec) throw new ApiError("NOT_FOUND", "Share link not found");
    const ok = await turnstile.verify(input.turnstileToken, c.req.header("CF-Connecting-IP") ?? null);
    if (!ok) throw new ApiError("TURNSTILE_FAILED", "Turnstile verification failed");
    const t = now();
    const res = await moderation.createReportIfUnderHourlyCap({
      traceId: rec.id,
      reporterIpHash: c.var.auth.ipPrefixHash,
      reason: input.reason,
      details: input.details,
      utcHour: utcHour(t),
      maxPerHour: REPORTS_PER_HOUR,
      now: t,
    });
    if (!res.ok) throw new ApiError("RATE_LIMITED", "Too many reports; try again later");
    const body: CreateReportResponse = { reportId: res.reportId };
    return c.json(body, 201);
  });

  return app;
}

import {
  ApiError,
  buildDownloadUrl,
  buildShareUrl,
  buildViewUrl,
  type GetTraceResponse,
  HEADERS,
  ListTracesQuerySchema,
  type ListTracesResponse,
  PatchTraceRequestSchema,
  type PatchTraceResponse,
  type RotateShareResponse,
  sha256Hex,
  TIER_LIMITS,
  type TicketResponse,
  TraceIdSchema,
  toTraceItem,
} from "@vt/contracts";
import { Hono } from "hono";
import { limit } from "../middleware/rateLimit";
import {
  type CoreContext,
  type CoreEnv,
  mintTickets,
  parseJsonBody,
  parseOr404,
  parseQuery,
  requireUser,
} from "./core-util";

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Owner-only trace management (PLAN §14.2). Every "not yours / missing / expired / deleted / quarantined" case is the
 * same 404 so another user's trace ids are never revealed. Guardrail never applies here: reads and deletes stay up.
 */
export function createTraceRoutes(): Hono<CoreEnv> {
  const app = new Hono<CoreEnv>();
  const read = limit("traces:read");
  const write = limit("traces:write");
  const del = limit("traces:delete");
  const rotate = limit("share:rotate");

  app.get("/api/v1/traces", read, async (c): Promise<Response> => {
    const user = requireUser(c, { allowSuspended: true });
    const { traces, now } = c.var.services;
    const query = parseQuery(c, ListTracesQuerySchema);
    const res = await traces.listByOwner(user.id, query, now());
    const body: ListTracesResponse = {
      items: res.items.map((t) => toTraceItem(t, c.env.APP_ORIGIN)),
      nextCursor: res.nextCursor,
    };
    return c.json(body);
  });

  app.get("/api/v1/traces/:id", read, async (c) => {
    const user = requireUser(c, { allowSuspended: true });
    const id = parseOr404(TraceIdSchema, c.req.param("id"));
    const { traces, now } = c.var.services;
    const rec = await traces.findOwnedById(user.id, id, now());
    if (!rec) throw new ApiError("NOT_FOUND", "Trace not found");
    const body: GetTraceResponse = { trace: toTraceItem(rec, c.env.APP_ORIGIN), viewCount: null };
    return c.json(body);
  });

  app.patch("/api/v1/traces/:id", write, async (c) => {
    const user = requireUser(c);
    const id = parseOr404(TraceIdSchema, c.req.param("id"));
    const patch = await parseJsonBody(c, PatchTraceRequestSchema);
    const { traces, now } = c.var.services;
    const limits = TIER_LIMITS[user.tier];
    // On a tier whose traces never expire there is nothing to extend: the request is accepted and changes nothing.
    const retentionDays = limits.retentionDays;
    if (patch.extendExpiry && retentionDays !== null && !limits.canExtendExpiry)
      throw new ApiError("FORBIDDEN", "Expiry cannot be extended");
    if (patch.visibility === "private" && !limits.canSetPrivate) {
      throw new ApiError("FORBIDDEN", "Private traces are not available");
    }
    const meta = {
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.description === undefined ? {} : { description: patch.description }),
      ...(patch.tags === undefined ? {} : { tags: patch.tags }),
      ...(patch.visibility === undefined ? {} : { visibility: patch.visibility }),
    };
    // One statement either way, so a refused extension applies nothing else from the request.
    const rec = patch.extendExpiry
      ? await traces.extendExpiryOwned(user.id, id, meta, now())
      : await traces.updateOwned(user.id, id, meta, now());
    if (rec === "quota_exceeded") {
      throw new ApiError(
        "QUOTA_EXCEEDED",
        "Expiry cannot be extended while the account is over its trace or storage limit",
        { limit: "extend_expiry" },
      );
    }
    if (!rec) throw new ApiError("NOT_FOUND", "Trace not found");
    const body: PatchTraceResponse = { trace: toTraceItem(rec, c.env.APP_ORIGIN) };
    return c.json(body);
  });

  app.post("/api/v1/traces/:id/share/rotate", rotate, async (c) => {
    const user = requireUser(c);
    const id = parseOr404(TraceIdSchema, c.req.param("id"));
    const { traces, now } = c.var.services;
    const t = now();
    const current = await traces.findOwnedById(user.id, id, t);
    if (!current) throw new ApiError("NOT_FOUND", "Trace not found");
    if (current.visibility !== "unlisted_link") {
      throw new ApiError("VALIDATION_ERROR", "Trace is private; make it link-shareable first");
    }
    const rec = await traces.rotateShareToken(user.id, id, t);
    if (!rec?.shareToken) throw new ApiError("NOT_FOUND", "Trace not found");
    const body: RotateShareResponse = { shareUrl: buildShareUrl(c.env.APP_ORIGIN, rec.shareToken) };
    return c.json(body);
  });

  app.delete("/api/v1/traces/:id", del, async (c) => {
    const id = parseOr404(TraceIdSchema, c.req.param("id"));
    if (!(await mayDelete(c, id))) throw new ApiError("NOT_FOUND", "Trace not found");
    const { traces, obs, now } = c.var.services;
    const info = await traces.softDeleteTrace({ id, now: now() });
    if (!info) throw new ApiError("NOT_FOUND", "Trace not found");
    try {
      await c.env.TRACE_BUCKET.delete(info.r2Key);
      await traces.markPurgedBatch([info.id], now());
    } catch (err) {
      // Left for the hourly Cron (state='deleted' AND r2_purged_at IS NULL).
      obs.log("warn", "r2_delete_failed", {
        traceId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return c.body(null, 204);
  });

  app.post("/api/v1/traces/:id/ticket", read, async (c) => {
    const user = requireUser(c, { allowSuspended: true });
    const id = parseOr404(TraceIdSchema, c.req.param("id"));
    const { traces, now } = c.var.services;
    const rec = await traces.findOwnedById(user.id, id, now());
    if (!rec) throw new ApiError("NOT_FOUND", "Trace not found");
    const { viewTicket, downloadTicket, exp } = await mintTickets(c, rec);
    const body: TicketResponse = {
      viewUrl: buildViewUrl(c.env.VIEWER_ORIGIN, viewTicket),
      downloadUrl: buildDownloadUrl(c.env.VIEWER_ORIGIN, downloadTicket),
      expiresAt: exp * 1000,
    };
    return c.json(body);
  });

  return app;
}

/** Owner of an active trace, OR anonymous holder of the one-time `X-Delete-Token` (never accepted in URLs). */
async function mayDelete(c: CoreContext, id: string): Promise<boolean> {
  const { traces, now } = c.var.services;
  const user = c.var.auth.user;
  if (user) {
    if (user.status === "deleting") throw new ApiError("ACCOUNT_DELETING", "Account is being deleted");
    if (await traces.findOwnedById(user.id, id, now())) return true;
  }
  // A Personal Access Token deletes only its owner's traces: no anonymous delete-token fallback (PLAN §14.5).
  if (c.var.auth.token) return false;
  const token = c.req.header(HEADERS.DELETE_TOKEN);
  if (!token || token.length > 128) {
    if (!user) throw new ApiError("UNAUTHORIZED", "Sign in or provide a delete token");
    return false;
  }
  const rec = await traces.findById(id);
  if (rec?.state !== "active" || rec.ownerId !== null || !rec.anonDeleteHash) return false;
  return timingSafeEqualHex(await sha256Hex(token), rec.anonDeleteHash);
}

import {
  type AdminActionResponse,
  type AdminEntitlementsResponse,
  type AdminOverviewResponse,
  type AdminReportsResponse,
  ApiError,
  DAY_MS,
  DismissReportRequestSchema,
  EntitlementIdSchema,
  GrantEntitlementRequestSchema,
  GuardrailUpdateRequestSchema,
  type GuardrailUpdateResponse,
  ListReportsQuerySchema,
  QuarantineRequestSchema,
  RevokeEntitlementRequestSchema,
  r2KeyFor,
  SuspendUserRequestSchema,
  SYSTEM_CONFIG_KEYS,
  TakedownRequestSchema,
  TraceIdSchema,
  type TraceRecord,
  type TraceRepo,
  toEntitlementView,
  utcDay,
} from "@vt/contracts";
import { queryAnalytics30d } from "@vt/observability";
import { Hono } from "hono";
import { z } from "zod";
import { limit } from "../middleware/rateLimit";
import {
  type CoreContext,
  type CoreEnv,
  parseJsonBody,
  parseOr404,
  parseQuery,
  requireAdminId,
} from "./core-util";

const UserIdParamSchema = z.string().min(1).max(128);

const GIB = 1024 ** 3;
const OK: AdminActionResponse = { ok: true };

/** Stream-copy an R2 object. Returns false when the source object is missing. */
async function copyObject(bucket: R2Bucket, from: string, to: string): Promise<boolean> {
  const src = await bucket.get(from);
  if (!src) return false;
  await bucket.put(to, src.body, src.httpMetadata ? { httpMetadata: src.httpMetadata } : {});
  return true;
}

/** Delete a copy only when it is not the trace's current key. */
async function deleteIfUnreferenced(
  bucket: R2Bucket,
  traces: TraceRepo,
  id: string,
  key: string,
): Promise<void> {
  if ((await traces.findById(id))?.r2Key !== key) await bucket.delete(key);
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Owner/admin-only moderation + observability API (PLAN §14.2). `auth.isAdmin` only; anonymous → 401. */
export function createAdminRoutes(): Hono<CoreEnv> {
  const app = new Hono<CoreEnv>();
  const admin = limit("admin");
  const guardrailLimit = limit("admin:guardrail");

  app.use("/api/v1/admin/*", async (c, next) => {
    requireAdminId(c);
    await next();
  });
  app.use("/api/v1/admin/*", admin);

  app.get("/api/v1/admin/overview", async (c) => {
    const { users, moderation, guardrail, now } = c.var.services;
    const [rollups, status, last, analytics30d] = await Promise.all([
      users.getAdminOverviewRollups(now()),
      guardrail.getStatus(),
      moderation.getSystemConfig(SYSTEM_CONFIG_KEYS.lastReconcile),
      queryAnalytics30d({
        dataset: c.env.APP_ORIGIN === "https://staging.viztracer.dev" ? "vt_events_staging" : "vt_events",
        accountId: c.env.CF_ACCOUNT_ID,
        apiToken: c.env.CF_ANALYTICS_API_TOKEN,
      }),
    ]);
    const lastValue = last?.value;
    const body: AdminOverviewResponse = {
      users: rollups.users,
      traces: rollups.traces,
      storage: { ...rollups.storage, maxBytes: Math.floor(status.maxStorageGb * GIB) },
      guardrail: {
        mode: status.mode,
        tripped: status.tripped,
        maxStorageGb: status.maxStorageGb,
        maxDailyUploads: status.maxDailyUploads,
      },
      topUsers: rollups.topUsers,
      analytics30d,
      lastReconcile:
        lastValue !== null && typeof lastValue === "object" && !Array.isArray(lastValue)
          ? (lastValue as Record<string, unknown>)
          : null,
    };
    return c.json(body);
  });

  app.get("/api/v1/admin/reports", async (c) => {
    const q = parseQuery(c, ListReportsQuerySchema);
    const items = await c.var.services.moderation.listReports({ status: q.status, limit: q.limit });
    const body: AdminReportsResponse = { items };
    return c.json(body);
  });

  app.post("/api/v1/admin/quarantine/:traceId", async (c) => {
    const adminId = requireAdminId(c);
    const id = parseOr404(TraceIdSchema, c.req.param("traceId"));
    const { reason } = await parseJsonBody(c, QuarantineRequestSchema);
    const { traces, moderation, obs, now } = c.var.services;
    const rec = await traces.findById(id);
    if (!rec) throw new ApiError("NOT_FOUND", "Trace not found");
    if (rec.state !== "active") throw new ApiError("VALIDATION_ERROR", `Trace is ${rec.state}, not active`);

    // Copy FIRST so the 7-day anon/ lifecycle rule can never destroy DMCA evidence; delete the old key last.
    let newKey = rec.r2Key;
    let copied = false;
    if (rec.r2Key.startsWith("anon/") || rec.r2Key.startsWith("traces/")) {
      const target = r2KeyFor("quarantine", id);
      copied = await copyObject(c.env.TRACE_BUCKET, rec.r2Key, target);
      if (copied) newKey = target;
      else obs.log("warn", "quarantine_blob_missing", { traceId: id, r2Key: rec.r2Key });
    }
    const res = await traces.quarantineTrace({ id, newR2Key: newKey, reason, now: now() });
    if (!res.ok) {
      if (copied) await deleteIfUnreferenced(c.env.TRACE_BUCKET, traces, id, newKey).catch(() => undefined);
      throw new ApiError(
        res.reason === "not_found" ? "NOT_FOUND" : "VALIDATION_ERROR",
        "Trace cannot be quarantined",
      );
    }
    if (res.oldR2Key !== newKey) {
      await deleteIfUnreferenced(c.env.TRACE_BUCKET, traces, id, res.oldR2Key).catch((e: unknown) =>
        obs.log("warn", "quarantine_old_delete_failed", { traceId: id, error: errMsg(e) }),
      );
    }
    await moderation.resolveReportsForTrace({
      traceId: id,
      status: "quarantined",
      resolvedBy: adminId,
      now: now(),
    });
    await moderation.appendAuditLog({ adminId, action: "quarantine", targetId: id, reason, now: now() });
    return c.json(OK);
  });

  app.post("/api/v1/admin/restore/:traceId", async (c) => {
    const adminId = requireAdminId(c);
    const id = parseOr404(TraceIdSchema, c.req.param("traceId"));
    const { traces, moderation, obs, now } = c.var.services;
    const rec = await traces.findById(id);
    if (!rec) throw new ApiError("NOT_FOUND", "Trace not found");
    if (rec.state !== "quarantined") throw new ApiError("VALIDATION_ERROR", "Trace is not quarantined");
    if (rec.ownerId === null) {
      throw new ApiError("VALIDATION_ERROR", "Anonymous or ownerless traces cannot be restored");
    }

    const target = r2KeyFor("traces", id);
    if (!(await copyObject(c.env.TRACE_BUCKET, rec.r2Key, target))) {
      throw new ApiError("NOT_FOUND", "Quarantined blob is missing from storage");
    }
    const t = now();
    const res = await traces.restoreQuarantinedTrace({ id, newR2Key: target, now: t });
    if (!res.ok) {
      await deleteIfUnreferenced(c.env.TRACE_BUCKET, traces, id, target).catch(() => undefined);
      throw new ApiError(
        res.reason === "not_found" ? "NOT_FOUND" : "VALIDATION_ERROR",
        `Cannot restore: ${res.reason}`,
      );
    }
    if (res.oldR2Key !== target) {
      await deleteIfUnreferenced(c.env.TRACE_BUCKET, traces, id, res.oldR2Key).catch((e: unknown) =>
        obs.log("warn", "restore_old_delete_failed", { traceId: id, error: errMsg(e) }),
      );
    }
    // Restoring means the admin judged the trace fine, so its quarantined reports are dismissed.
    await moderation.resolveReportsForTrace({
      traceId: id,
      status: "dismissed",
      resolvedBy: adminId,
      now: now(),
    });
    await moderation.appendAuditLog({
      adminId,
      action: "restore",
      targetId: id,
      reason: "restored to private",
      now: now(),
    });
    return c.json(OK);
  });

  // ---- Manual Pro grants (PLAN §14.7). The grant / revoke and its audit row are one batch in the repository. ----
  const entitlementsOf = async (c: CoreContext, userId: string): Promise<AdminEntitlementsResponse> => {
    const { entitlements } = c.var.services;
    const tier = await entitlements.getTier(userId);
    if (!tier) throw new ApiError("NOT_FOUND", "User not found");
    return { tier, items: (await entitlements.listByUser(userId)).map(toEntitlementView) };
  };

  app.get("/api/v1/admin/users/:userId/entitlements", async (c) => {
    requireAdminId(c);
    return c.json(await entitlementsOf(c, parseOr404(UserIdParamSchema, c.req.param("userId"))));
  });

  app.post("/api/v1/admin/users/:userId/entitlements", async (c) => {
    const adminId = requireAdminId(c);
    const userId = parseOr404(UserIdParamSchema, c.req.param("userId"));
    const input = await parseJsonBody(c, GrantEntitlementRequestSchema);
    const { entitlements, now } = c.var.services;
    const t = now();
    const granted = await entitlements.grantManual({
      userId,
      tier: input.tier,
      expiresAt: input.days === undefined ? null : t + input.days * DAY_MS,
      adminId,
      reason: input.reason,
      now: t,
    });
    if (!granted) throw new ApiError("NOT_FOUND", "User not found");
    return c.json(await entitlementsOf(c, userId));
  });

  // Only `manual` grants can be revoked here; a Sponsors grant follows GitHub.
  app.post("/api/v1/admin/entitlements/:id/revoke", async (c) => {
    const adminId = requireAdminId(c);
    const id = parseOr404(EntitlementIdSchema, c.req.param("id"));
    const input = await parseJsonBody(c, RevokeEntitlementRequestSchema);
    const { entitlements, now } = c.var.services;
    const revoked = await entitlements.revokeManual({ id, adminId, reason: input.reason, now: now() });
    if (!revoked) throw new ApiError("NOT_FOUND", "No active manual grant with this id");
    return c.json(await entitlementsOf(c, revoked.userId));
  });

  app.post("/api/v1/admin/takedown/:traceId", async (c) => {
    const adminId = requireAdminId(c);
    const id = parseOr404(TraceIdSchema, c.req.param("traceId"));
    const input = await parseJsonBody(c, TakedownRequestSchema);
    const { traces, users, moderation, obs, now } = c.var.services;
    if (input.suspendOwner && (await traces.findById(id))?.ownerId === adminId)
      throw new ApiError("VALIDATION_ERROR", "Admins cannot suspend themselves");
    let info: Pick<TraceRecord, "r2Key" | "ownerId" | "sha256"> | null = await traces.softDeleteTrace({
      id,
      now: now(),
      includeQuarantined: true,
    });
    if (!info) {
      // Already deleted (by its owner or by expiry): the row keeps the hash, so a re-upload can still be blocked.
      const rec = await traces.findById(id);
      if (rec?.state !== "deleted") throw new ApiError("NOT_FOUND", "Trace not found or not takedown-able");
      info = rec;
    }
    try {
      await c.env.TRACE_BUCKET.delete(info.r2Key);
      await traces.markPurgedBatch([id], now());
    } catch (e) {
      obs.log("warn", "takedown_r2_delete_failed", { traceId: id, error: errMsg(e) }); // Cron retries
    }
    await moderation.blockHash({
      sha256: info.sha256,
      reason: input.reason,
      reportedTraceId: id,
      blockedBy: adminId,
      now: now(),
    });
    if (input.suspendOwner && info.ownerId) {
      const changed = await users.setStatus(info.ownerId, "suspended", now());
      await users.revokeSessions(info.ownerId);
      if (changed) {
        await moderation.appendAuditLog({
          adminId,
          action: "suspend_user",
          targetId: info.ownerId,
          reason: `takedown ${id}: ${input.reason}`,
          now: now(),
        });
      }
    }
    await moderation.resolveReportsForTrace({
      traceId: id,
      status: "taken_down",
      resolvedBy: adminId,
      now: now(),
    });
    await moderation.appendAuditLog({
      adminId,
      action: "takedown",
      targetId: id,
      reason: input.reason,
      now: now(),
    });
    return c.json(OK);
  });

  app.post("/api/v1/admin/reports/:id/dismiss", async (c) => {
    const adminId = requireAdminId(c);
    const reportId = c.req.param("id");
    const { reason } = await parseJsonBody(c, DismissReportRequestSchema);
    const { moderation, now } = c.var.services;
    const changed = await moderation.resolveReport({
      id: reportId,
      status: "dismissed",
      resolvedBy: adminId,
      now: now(),
    });
    if (!changed) throw new ApiError("NOT_FOUND", "Open report not found");
    await moderation.appendAuditLog({
      adminId,
      action: "dismiss_report",
      targetId: reportId,
      reason,
      now: now(),
    });
    return c.json(OK);
  });

  app.post("/api/v1/admin/users/:userId/suspend", async (c) => {
    const adminId = requireAdminId(c);
    const userId = c.req.param("userId");
    const input = await parseJsonBody(c, SuspendUserRequestSchema);
    if (input.suspended && userId === adminId)
      throw new ApiError("VALIDATION_ERROR", "Admins cannot suspend themselves");
    const { users, moderation, now } = c.var.services;
    const status = input.suspended ? "suspended" : "active";
    const changed = await users.setStatus(userId, status, now());
    if (!changed) {
      const found = await users.getProfileWithUsage(userId, { utcDay: utcDay(now()), isAdmin: false });
      if (!found || found.user.status === "deleting")
        throw new ApiError("NOT_FOUND", "User not found or account is being deleted");
    }
    if (input.suspended) await users.revokeSessions(userId);
    if (!changed) return c.json(OK);
    await moderation.appendAuditLog({
      adminId,
      action: input.suspended ? "suspend_user" : "unsuspend_user",
      targetId: userId,
      reason: input.reason,
      now: now(),
    });
    return c.json(OK);
  });

  app.post("/api/v1/admin/guardrail", guardrailLimit, async (c) => {
    const adminId = requireAdminId(c);
    const input = await parseJsonBody(c, GuardrailUpdateRequestSchema);
    const { guardrail, moderation, now } = c.var.services;
    const s = await guardrail.update(input);
    await moderation.appendAuditLog({
      adminId,
      action: "guardrail_update",
      targetId: "guardrail",
      reason: JSON.stringify(input),
      now: now(),
    });
    const body: GuardrailUpdateResponse = {
      guardrail: {
        mode: s.mode,
        tripped: s.tripped,
        maxStorageGb: s.maxStorageGb,
        maxDailyUploads: s.maxDailyUploads,
      },
    };
    return c.json(body);
  });

  return app;
}

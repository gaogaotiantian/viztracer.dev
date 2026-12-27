// PUT /api/v1/uploads — atomic pending → active single-PUT upload (PLAN §13.2A, §14.2).
// Rate limiting, CSRF/Origin and auth middleware are applied by app wiring, not here.
import {
  ApiError,
  actorKeyForIp,
  actorKeyForUser,
  appPaths,
  buildShareUrl,
  DAY_MS,
  decodeUploadMeta,
  HEADERS,
  newId,
  type ObservabilitySink,
  type ReserveBase,
  type ReserveResult,
  r2KeyFor,
  randomToken,
  sha256Hex,
  TIER_LIMITS,
  toTraceItem,
  type UploadResponse,
  utcDay,
  type Visibility,
} from "@vt/contracts";
import type { AppEnv, AppVariables } from "@vt/contracts/env";
import { deleteKeys, streamValidatedUploadToR2, UploadCleanupFailed } from "@vt/storage";
import { Hono } from "hono";

const SHA256_RE = /^[0-9a-f]{64}$/;

function parseContentLength(header: string | undefined): number {
  if (header === undefined || !/^\d+$/.test(header.trim())) {
    throw new ApiError("VALIDATION_ERROR", "Content-Length header is required");
  }
  const n = Number(header.trim());
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new ApiError("VALIDATION_ERROR", "Content-Length must be > 0");
  return n;
}

export function createUploadRoutes() {
  const app = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

  app.put("/api/v1/uploads", async (c) => {
    const { services, auth } = c.var;
    const startedAt = Date.now();
    const user = auth.user;
    const tier = user ? "free" : "anonymous";
    const limits = TIER_LIMITS[tier];
    const actorHash = user
      ? await sha256Hex(`${actorKeyForUser(user.id)}:${c.env.IP_HASH_SALT}`)
      : auth.ipPrefixHash;

    try {
      // ---- 1. Pre-checks (nothing touches R2 or the body) ----
      const contentLength = parseContentLength(c.req.header("Content-Length"));
      if (contentLength > limits.maxCompressedBytes) {
        throw new ApiError("FILE_TOO_LARGE", `Upload exceeds ${limits.maxCompressedBytes} bytes`, {
          maxBytes: limits.maxCompressedBytes,
        });
      }
      if (user?.status === "suspended") throw new ApiError("ACCOUNT_SUSPENDED", "Account is suspended");
      if (user?.status === "deleting") throw new ApiError("ACCOUNT_DELETING", "Account is being deleted");
      if (!user) {
        const token = c.req.header(HEADERS.TURNSTILE_TOKEN);
        const ok = token
          ? await services.turnstile.verify(token, c.req.header("CF-Connecting-IP") ?? null)
          : false;
        if (!ok) throw new ApiError("TURNSTILE_FAILED", "Turnstile verification failed");
      }
      // Global usage is a pre-check, not an atomic admission limit; in-flight uploads can overshoot it.
      if (await services.guardrail.isUploadBlocked()) {
        throw new ApiError("GUARDRAIL_ACTIVE", "Uploads are temporarily disabled");
      }
      const meta = decodeUploadMeta(c.req.header(HEADERS.TRACE_META));
      const sha256 = c.req.header(HEADERS.TRACE_SHA256)?.trim() ?? "";
      if (!SHA256_RE.test(sha256)) {
        throw new ApiError("VALIDATION_ERROR", `${HEADERS.TRACE_SHA256} must be 64 lowercase hex characters`);
      }
      if (await services.moderation.isHashBlocked(sha256)) {
        throw new ApiError("BLOCKED_HASH", "This content cannot be uploaded");
      }

      // ---- 2. Atomic reservation BEFORE R2 ----
      const now = services.now();
      const id = newId("tr", now);
      const visibility: Visibility = user ? "private" : "unlisted_link";
      const r2Key = r2KeyFor(user ? "traces" : "anon", id);
      const base: ReserveBase = {
        id,
        r2Key,
        actorKey: user ? actorKeyForUser(user.id) : actorKeyForIp(auth.ipPrefixHash),
        title: meta.title,
        description: meta.description,
        tags: meta.tags,
        visibility,
        hasSourceCode: meta.hasSourceCode,
        isScrubbed: meta.isScrubbed,
        summary: meta.summary,
        compressedBytes: contentLength,
        sha256,
        expiresAt: now + limits.retentionDays * DAY_MS,
        utcDay: utcDay(now),
        now,
        limits,
      };
      let anonDeleteToken: string | null = null;
      let reserved: ReserveResult;
      if (user) {
        reserved = await services.traces.reservePendingRegistered({ ...base, ownerId: user.id });
      } else {
        anonDeleteToken = randomToken();
        reserved = await services.traces.reservePendingAnonymous({
          ...base,
          anonDeleteHash: await sha256Hex(anonDeleteToken),
        });
      }
      if (!reserved.ok) {
        if (reserved.code === "QUOTA_EXCEEDED") {
          const { limit, used, max } = reserved;
          const message =
            limit === "traces"
              ? `Trace limit reached (${used} / ${max} traces)`
              : `Storage quota reached (${used} / ${max} bytes)`;
          throw new ApiError("QUOTA_EXCEEDED", message, { limit, used, max });
        }
        throw reserved.code === "RATE_LIMITED"
          ? new ApiError("RATE_LIMITED", "Daily upload limit reached")
          : new ApiError(
              reserved.code,
              reserved.code === "ACCOUNT_DELETING" ? "Account is being deleted" : "Account is suspended",
            );
      }

      // ---- 3. Stream validation + R2 put (early abort) ----
      try {
        await streamValidatedUploadToR2({
          bucket: c.env.TRACE_BUCKET,
          body: c.req.raw.body,
          contentLength,
          maxDecompressedBytes: limits.maxRawBytes,
          r2Key,
          sha256Hex: sha256,
        });
      } catch (err) {
        if (!(err instanceof UploadCleanupFailed)) await services.traces.failPendingTrace(id);
        throw err;
      }

      // ---- 4. Activate (CAS) ----
      const activated = await services.traces.activatePendingTrace({
        id,
        shareToken: visibility === "unlisted_link" ? randomToken() : null,
        utcDay: base.utcDay,
        now: services.now(),
      });
      if (!activated.ok) {
        await deleteKeys(c.env.TRACE_BUCKET, [r2Key]);
        throw new ApiError("INTERNAL_ERROR", "Upload could not be finalized");
      }

      const rec = activated.trace;
      const trace = toTraceItem(rec, c.env.APP_ORIGIN);
      const body: UploadResponse = {
        trace,
        viewUrl:
          rec.shareToken && !user
            ? buildShareUrl(c.env.APP_ORIGIN, rec.shareToken)
            : `${c.env.APP_ORIGIN}${appPaths.trace(rec.id)}`,
        shareUrl: trace.shareUrl,
        anonDeleteToken,
      };
      services.obs.track({
        type: "upload_completed",
        actorHash,
        traceId: rec.id,
        bytes: contentLength,
        durationMs: Date.now() - startedAt,
      });
      return c.json(body, 201);
    } catch (err) {
      trackRejected(services.obs, err, actorHash);
      throw err;
    }
  });

  return app;
}

function trackRejected(obs: ObservabilitySink, err: unknown, actorHash: string): void {
  obs.track({
    type: "upload_rejected",
    actorHash,
    detail: err instanceof ApiError ? err.code : "INTERNAL_ERROR",
  });
}

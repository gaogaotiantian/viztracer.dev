import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ApiErrorSchema, MeResponseSchema } from "@vt/contracts";
import type { AppEnv } from "@vt/contracts/env";
import { seedTrace, seedUser } from "@vt/test-fixtures";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { APP_ORIGIN, call, fakeAssets, sessionCookie, VIEWER_ORIGIN } from "./support";

describe("production app wiring", () => {
  it("applies CSRF, security headers, and the canonical 404 envelope", async () => {
    const csrf = await call("/api/v1/me", {
      method: "DELETE",
      headers: { Origin: "https://viewer.app.test" },
    });
    expect(csrf.status).toBe(403);
    expect(ApiErrorSchema.parse(await csrf.json()).error.code).toBe("INVALID_ORIGIN");

    const missing = await call("/api/v1/does-not-exist");
    expect(missing.status).toBe(404);
    expect(ApiErrorSchema.parse(await missing.json()).error.code).toBe("NOT_FOUND");
    expect(missing.headers.get("X-Request-Id")).toBeTruthy();
    expect(missing.headers.get("Strict-Transport-Security")).toBe("max-age=31536000; includeSubDomains");
    expect(missing.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(missing.headers.get("X-Frame-Options")).toBe("DENY");
    expect(missing.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(missing.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  });

  it("serves the anonymous registered-path check as a 200 response", async () => {
    const response = await call("/api/v1/me");
    const body = MeResponseSchema.parse(await response.json());
    expect(response.status).toBe(200);
    expect(body.user).toBeNull();
    expect(body.limits.maxCompressedBytes).toBeGreaterThan(0);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });
});

describe("same-site CSRF through the real app", () => {
  // Authenticated callers must be blocked too: the Origin check runs before auth and before any body is read.
  let cookie = "";
  beforeAll(async () => {
    const owner = await seedUser(env.DB, { id: "usr_wiring_owner" });
    cookie = await sessionCookie(owner);
  });

  it.each([
    ["PUT", "/api/v1/uploads"],
    ["PATCH", "/api/v1/traces/tr_csrfcheck0001"],
    ["POST", "/api/v1/traces/tr_csrfcheck0001/share/rotate"],
    ["DELETE", "/api/v1/traces/tr_csrfcheck0001"],
    ["POST", "/api/v1/traces/tr_csrfcheck0001/ticket"],
    ["POST", "/api/v1/share/OgTokenNeverUsed000001/report"],
    ["DELETE", "/api/v1/me"],
    ["POST", "/api/v1/admin/guardrail"],
  ])("%s %s with the viewer origin -> 403 INVALID_ORIGIN", async (method, path) => {
    const res = await call(path, { method, headers: { Origin: VIEWER_ORIGIN, Cookie: cookie } });
    expect(res.status).toBe(403);
    expect(ApiErrorSchema.parse(await res.json()).error.code).toBe("INVALID_ORIGIN");
  });

  it("the same authenticated request from the app origin passes CSRF (reaches the handler)", async () => {
    const res = await call("/api/v1/traces/tr_csrfcheck0001", {
      method: "DELETE",
      headers: { Origin: APP_ORIGIN, Cookie: cookie },
    });
    expect(res.status).toBe(404);
    expect(ApiErrorSchema.parse(await res.json()).error.code).toBe("NOT_FOUND");
  });

  it("authenticated JSON is never cacheable, and routes keep their own Cache-Control", async () => {
    for (const [path, status] of [
      ["/api/v1/traces", 200],
      ["/api/v1/traces/tr_csrfcheck0001", 404],
    ] as const) {
      const res = await call(path, { headers: { Cookie: cookie } });
      expect(res.status, path).toBe(status);
      expect(res.headers.get("Cache-Control"), path).toBe("private, no-store");
    }
    const share = await call("/api/v1/share/OgTokenNeverUsed000001");
    expect(share.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("/s/:token through the real app", () => {
  const INDEX = `<!doctype html><html><head><title>VizTracer</title>
<meta name="description" content="generic desc">
<meta property="og:title" content="VizTracer">
<meta property="og:description" content="generic og desc">
<meta name="twitter:title" content="VizTracer">
<meta name="twitter:description" content="generic tw desc">
</head><body><div id="root"></div></body></html>`;

  it("HTMLRewriter escapes a hostile title in OG tags; unknown tokens get the generic page", async () => {
    const token = "WiringShareToken00001";
    await seedTrace(env.DB, {
      createdAt: Date.now(), // the real app uses the real clock; the seed default is a fixed date that expires
      visibility: "unlisted_link",
      shareToken: token,
      title: `"><script>alert(1)</script>`,
      summary: { durationMs: 1500, eventCount: 42, viztracerVersion: "2.0.1" },
    });
    const res = await call(`/s/${token}`, {}, { ASSETS: fakeAssets(INDEX) });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain('"><script');
    expect(html).toContain('<meta property="og:title" content="&quot; script alert(1) /script"');
    expect(html).toContain("1.50 s · 42 events · VizTracer 2.0.1");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store, no-transform");

    const unknown = await call("/s/WiringShareTokenUnknown1", {}, { ASSETS: fakeAssets(INDEX) });
    const generic = await unknown.text();
    expect(unknown.status).toBe(200);
    expect(generic).toContain('<meta property="og:title" content="VizTracer">');
  });
});

describe("scheduled handler", () => {
  it("runs reconcile: reaps a stale pending upload (row + R2 object) and records last_reconcile", async () => {
    const stale = await seedTrace(env.DB, { state: "pending", createdAt: Date.now() - 2 * 60 * 60_000 });
    await env.TRACE_BUCKET.put(`anon/${stale}.json.gz`, "partial");

    const controller: ScheduledController = { scheduledTime: Date.now(), cron: "0 * * * *", noRetry() {} };
    const ctx = createExecutionContext();
    // The test env has every AppEnv binding except ASSETS, which reconcile never touches.
    worker.scheduled(controller, { ...env } as unknown as AppEnv, ctx);
    await waitOnExecutionContext(ctx);

    expect(await env.DB.prepare("SELECT id FROM traces WHERE id=?").bind(stale).first()).toBeNull();
    expect(await env.TRACE_BUCKET.head(`anon/${stale}.json.gz`)).toBeNull();
    expect(
      await env.DB.prepare("SELECT key FROM system_config WHERE key='last_reconcile'").first<{
        key: string;
      }>(),
    ).toEqual({ key: "last_reconcile" });
  });
});

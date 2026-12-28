import { SEED_CREATED_AT, seedTrace } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { APP_ORIGIN } from "../harness";
import { db, makeCoreApp, traceId } from "./support";

const INDEX = `<!doctype html><html><head><title>VizTracer</title>
<meta name="description" content="generic desc">
<meta property="og:title" content="VizTracer">
<meta property="og:description" content="generic og desc">
<meta property="og:image" content="/og-card.png">
<meta name="twitter:image" content="/og-card.png">
<meta name="twitter:title" content="VizTracer">
<meta name="twitter:description" content="generic tw desc">
</head><body><div id="root"></div></body></html>`;
const assets = {
  ASSETS: {
    fetch: async () => new Response(INDEX, { headers: { "Content-Type": "text/html" } }),
  } as unknown as Fetcher,
};
const t = makeCoreApp();

describe("GET /s/:token", () => {
  it("injects escaped bounded OG tags for an active unlisted trace", async () => {
    const evil = `"><script>alert(1)</script>${"x".repeat(300)}`;
    const token = "OgTokenActive00000001";
    await seedTrace(db(), {
      id: traceId("C", 1),
      visibility: "unlisted_link",
      shareToken: token,
      title: evil,
      summary: { durationMs: 1500, eventCount: 12345, viztracerVersion: "2.0.1" },
    });
    const res = await t.request(`/s/${token}`, {}, assets);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('"><script');
    expect(html).toContain('<meta property="og:title" content="&quot; script alert(1) /script xxx');
    expect(html).toContain("1.50 s · 12,345 events · VizTracer 2.0.1");
    expect(html).not.toContain("generic og desc");
    expect(html).toContain(`<meta property="og:image" content="${APP_ORIGIN}/og-card.png">`);
    expect(html).toContain(`<meta name="twitter:image" content="${APP_ORIGIN}/og-card.png">`);
    expect(html).toMatch(/<title>[^<]{1,140}<\/title>/);
    expect(html).toContain("... - VizTracer</title>");
    expect(html).toContain('<div id="root">');
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store, no-transform");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  });

  it("redirects a trailing slash to the same link without ever leaving the app origin", async () => {
    const open = (path: string) => t.request(path, { redirect: "manual" }, assets);
    const res = await open("/s/OgTokenActive00000001/?utm=a%2Fb&x=1");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/s/OgTokenActive00000001?utm=a%2Fb&x=1");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");

    for (const path of [
      "/s//evil.example/",
      "/s///evil.example/",
      "/s/%2F%2Fevil.example/",
      "/s/%5Cevil.example/",
    ]) {
      const location = (await open(path)).headers.get("Location");
      if (location) expect(new URL(location, APP_ORIGIN).origin, path).toBe(APP_ORIGIN);
    }
  });

  it("serves the generic page without trace data for unknown, private and expired tokens", async () => {
    await seedTrace(db(), {
      id: traceId("C", 2),
      visibility: "private",
      shareToken: "OgPrivate0000000001",
      title: "SECRET-TITLE",
    });
    await seedTrace(db(), {
      id: traceId("C", 3),
      visibility: "unlisted_link",
      shareToken: "OgExpired0000000001",
      title: "SECRET-TITLE",
      expiresAt: SEED_CREATED_AT,
    });
    for (const token of ["OgUnknown0000000001", "OgPrivate0000000001", "OgExpired0000000001", "x"]) {
      const res = await t.request(`/s/${token}`, {}, assets);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain(`<meta property="og:image" content="${APP_ORIGIN}/og-card.png">`);
      expect(html).toContain(`<meta name="twitter:image" content="${APP_ORIGIN}/og-card.png">`);
      expect(html).toContain('<meta property="og:title" content="VizTracer">');
      expect(html).toContain('<meta property="og:description" content="generic og desc">');
      expect(html).not.toContain("SECRET-TITLE");
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    }
  });
});

import { ApiError } from "@vt/contracts";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it } from "vitest";
import { makeTestApp, VIEWER_ORIGIN } from "../harness";

describe("api middleware harness", () => {
  const t = makeTestApp((app) => {
    app.post("/api/v1/echo", (c) => c.json({ ok: true }));
    app.get("/api/v1/boom", () => {
      throw new ApiError("QUOTA_EXCEEDED", "full");
    });
    app.get("/api/v1/crash", () => {
      throw new Error("secret detail");
    });
    app.get("/api/v1/db-crash", async (c) => {
      // A real failed query: Drizzle's error message carries the SQL and every bound parameter.
      await drizzle(c.env.DB).run(sql`SELECT * FROM no_such_table WHERE code = ${"bound-secret-value"}`);
      return c.body(null, 204);
    });
  });

  it("rejects same-site viewer-origin CSRF with 403 INVALID_ORIGIN", async () => {
    const res = await t.request("/api/v1/echo", { method: "POST", headers: { Origin: VIEWER_ORIGIN } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("INVALID_ORIGIN");
  });

  it("requires JSON content-type on body-bearing requests but allows body-less POST", async () => {
    const bad = await t.request("/api/v1/echo", {
      method: "POST",
      body: "x=1",
      headers: { "Content-Type": "text/plain" },
    });
    expect(bad.status).toBe(400);
    const ok = await t.request("/api/v1/echo", { method: "POST" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("X-Frame-Options")).toBe("DENY");
    expect(ok.headers.get("X-Request-Id")).toBeTruthy();
  });

  it("maps ApiError to the envelope and hides unexpected errors", async () => {
    const boom = await t.request("/api/v1/boom");
    expect(boom.status).toBe(403);
    const crash = await t.request("/api/v1/cr%61sh");
    expect(crash.status).toBe(500);
    expect(await crash.text()).not.toContain("secret detail");
    expect(t.sink.events.some((e) => e.type === "error_5xx")).toBe(true);
    // Logged as matched, so path-based token redaction sees through percent-encoding.
    expect(t.sink.logs.find((l) => l.msg === "unhandled_error")?.fields?.path).toBe("/api/v1/crash");

    // A failed query is logged without its bound parameters (they can be device codes or token hashes).
    expect((await t.request("/api/v1/db-crash")).status).toBe(500);
    const dbLog = t.sink.logs.find((l) => l.fields?.path === "/api/v1/db-crash");
    expect(String(dbLog?.fields?.error)).toContain("no_such_table");
    expect(JSON.stringify(dbLog)).not.toContain("bound-secret-value");
  });
});

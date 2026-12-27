import { describe, expect, it } from "vitest";
import { appCsp, assertOrigin, buildHeadersFile, resolveOrigins } from "../headers";

describe("Vite origins", () => {
  it("requires both origins for builds", () => {
    expect(() => resolveOrigins({}, "build")).toThrow("VITE_APP_ORIGIN, VITE_VIEWER_ORIGIN required");
    expect(() => resolveOrigins({ VITE_APP_ORIGIN: "", VITE_VIEWER_ORIGIN: "" }, "build")).toThrow(
      "VITE_APP_ORIGIN, VITE_VIEWER_ORIGIN required",
    );
    expect(() => resolveOrigins({ VITE_APP_ORIGIN: "https://app.example.com" }, "build")).toThrow(
      "VITE_VIEWER_ORIGIN required",
    );
    expect(() => resolveOrigins({ VITE_VIEWER_ORIGIN: "https://viewer.example.com" }, "build")).toThrow(
      "VITE_APP_ORIGIN required",
    );
  });

  it("uses localhost origins for the dev server", () => {
    expect(resolveOrigins({}, "serve")).toEqual({
      appOrigin: "http://localhost:8787",
      viewerOrigin: "http://localhost:8788",
    });
  });

  it("validates both configured origins", () => {
    const env = {
      VITE_APP_ORIGIN: "https://app.example.com",
      VITE_VIEWER_ORIGIN: "https://viewer.example.com",
    };
    expect(resolveOrigins(env, "build")).toEqual({
      appOrigin: env.VITE_APP_ORIGIN,
      viewerOrigin: env.VITE_VIEWER_ORIGIN,
    });
    expect(() =>
      resolveOrigins({ ...env, VITE_APP_ORIGIN: "https://app.example.com/path" }, "build"),
    ).toThrow("VITE_APP_ORIGIN");
    expect(() =>
      resolveOrigins({ ...env, VITE_VIEWER_ORIGIN: "https://viewer.example.com/" }, "build"),
    ).toThrow("VITE_VIEWER_ORIGIN");
  });
});

describe("_headers generation", () => {
  it("emits the app security headers with the env-specific viewer frame-src", () => {
    const file = buildHeadersFile("https://viewer.example.com");
    expect(file).toContain("X-Frame-Options: DENY");
    expect(file).toContain("frame-src https://viewer.example.com https://challenges.cloudflare.com");
    expect(file).toMatch(/\/assets\/\*\n {2}Cache-Control: public, max-age=31536000, immutable/);
    expect(file).toMatch(/\/index\.html\n {2}Cache-Control: no-cache/);
  });

  it("prevents HTML injection and excludes only staging from search results", () => {
    const staging = buildHeadersFile("https://staging-viewer.viztracer.dev", true);
    expect(staging).toContain("Cache-Control: no-transform");
    expect(staging).toContain("X-Robots-Tag: noindex");
    expect(buildHeadersFile("https://viewer.viztracer.dev")).not.toContain("noindex");
  });

  it("keeps the static-asset CSP identical to the Worker CSP", async () => {
    // Dynamic path so the web tsconfig never type-checks API (workers-types) sources.
    const securityModule = new URL("../../api/src/middleware/security.ts", import.meta.url).pathname;
    const mod = (await import(/* @vite-ignore */ securityModule)) as { appCsp(o: string): string };
    expect(appCsp("https://viewer.example.com")).toBe(mod.appCsp("https://viewer.example.com"));
  });

  it("rejects anything that is not a bare http(s) origin", () => {
    expect(() => assertOrigin("https://viewer.example.com/")).toThrow();
    expect(() => assertOrigin("javascript:alert(1)")).toThrow();
    expect(() => buildHeadersFile("viewer.example.com")).toThrow();
    expect(assertOrigin("http://localhost:8788")).toBe("http://localhost:8788");
    expect(assertOrigin("https://staging.example.com", "VITE_APP_ORIGIN")).toBe(
      "https://staging.example.com",
    );
    expect(() => assertOrigin("https://staging.example.com/path", "VITE_APP_ORIGIN")).toThrow(
      "VITE_APP_ORIGIN",
    );
  });
});

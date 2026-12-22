import { describe, expect, it } from "vitest";
import { appCsp, assertOrigin, buildHeadersFile } from "../headers";

describe("_headers generation", () => {
  it("emits the app security headers with the env-specific viewer frame-src", () => {
    const file = buildHeadersFile("https://viewer.example.com");
    expect(file).toContain("X-Frame-Options: DENY");
    expect(file).toContain("frame-src https://viewer.example.com https://challenges.cloudflare.com");
    expect(file).toMatch(/\/assets\/\*\n {2}Cache-Control: public, max-age=31536000, immutable/);
    expect(file).toMatch(/\/index\.html\n {2}Cache-Control: no-cache/);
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
  });
});

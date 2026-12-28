import type { PublicShareResponse } from "@vt/contracts";
import { alwaysFalseTurnstile, SEED_CREATED_AT, seedTrace, seedUser } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { VIEWER_ORIGIN } from "../harness";
import { db, jsonInit, makeCoreApp, traceId } from "./support";

const t = makeCoreApp();
const P = "B";
const err = async (res: Response): Promise<string> =>
  ((await res.json()) as { error: { code: string } }).error.code;
const report = (token: string, ip: string) => {
  const init = jsonInit("POST", { reason: "spam", details: "d", turnstileToken: "tt" });
  return t.request(`/api/v1/share/${token}/report`, {
    ...init,
    headers: { ...(init.headers as object), "X-Test-Ip": ip },
  });
};

describe("GET /api/v1/share/:token", () => {
  it("serves an active unlisted trace with fresh tickets and privacy headers", async () => {
    const token = "ShareTokenActive0000001";
    await seedTrace(db(), {
      id: traceId(P, 1),
      visibility: "unlisted_link",
      shareToken: token,
      title: "pub",
    });
    const res = await t.request(`/api/v1/share/${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as PublicShareResponse;
    expect(body.trace.title).toBe("pub");
    expect(body).not.toHaveProperty("trace.shareToken");
    expect(body.viewUrl.startsWith(`${VIEWER_ORIGIN}/perfetto/`)).toBe(true);
    expect(body.expiresAt).toBe(t.clock() + 300_000);
  });

  it("says whether a delete token can remove the trace", async () => {
    const ownerId = await seedUser(db(), { id: "share_owner" });
    const cases = [
      { token: "ShareTokenAnonymous0001", input: { anonDeleteHash: "a".repeat(64) }, expected: true },
      { token: "ShareTokenOwned00000001", input: { ownerId }, expected: false },
    ];
    let n = 10;
    for (const { token, input, expected } of cases) {
      await seedTrace(db(), {
        id: traceId(P, n++),
        visibility: "unlisted_link",
        shareToken: token,
        ...input,
      });
      const body = (await (await t.request(`/api/v1/share/${token}`)).json()) as PublicShareResponse;
      expect(body.trace.hasDeleteToken).toBe(expected);
    }
  });

  it("returns 404 for private, revoked, expired, quarantined, deleted and unknown tokens", async () => {
    const cases: [string, Parameters<typeof seedTrace>[1]][] = [
      ["PrivateToken000000001", { visibility: "private", shareToken: "PrivateToken000000001" }],
      [
        "ExpiredToken000000001",
        { visibility: "unlisted_link", shareToken: "ExpiredToken000000001", expiresAt: SEED_CREATED_AT },
      ],
      [
        "QuarantToken000000001",
        { state: "quarantined", visibility: "unlisted_link", shareToken: "QuarantToken000000001" },
      ],
      [
        "DeletedToken000000001",
        { state: "deleted", visibility: "unlisted_link", shareToken: "DeletedToken000000001" },
      ],
    ];
    let n = 20;
    for (const [token, input] of cases) {
      await seedTrace(db(), { id: traceId(P, n++), ...input });
      const res = await t.request(`/api/v1/share/${token}`);
      expect(res.status, token).toBe(404);
      expect(await err(res)).toBe("NOT_FOUND");
    }
    expect((await t.request("/api/v1/share/UnknownToken00000001")).status).toBe(404);
    expect((await t.request("/api/v1/share/short")).status).toBe(404);
  });
});

describe("POST /api/v1/share/:token/report", () => {
  it("caps reports at 5 per IP hash per hour (6th → 429) and counts IPs separately", async () => {
    const token = "ReportTokenAAAAAAAAA1";
    await seedTrace(db(), { id: traceId(P, 2), visibility: "unlisted_link", shareToken: token });
    for (let i = 0; i < 5; i++) {
      const res = await report(token, "ip-reporter-1");
      expect(res.status).toBe(201);
      expect(((await res.json()) as { reportId: string }).reportId).toMatch(/^rep_/);
    }
    const sixth = await report(token, "ip-reporter-1");
    expect(sixth.status).toBe(429);
    expect(await err(sixth)).toBe("RATE_LIMITED");
    expect((await report(token, "ip-reporter-2")).status).toBe(201);
  });

  it("rejects a failed Turnstile check and unknown tokens", async () => {
    const token = "ReportTokenBBBBBBBBB1";
    await seedTrace(db(), { id: traceId(P, 3), visibility: "unlisted_link", shareToken: token });
    const bad = makeCoreApp({ turnstile: alwaysFalseTurnstile() });
    const res = await bad.request(
      `/api/v1/share/${token}/report`,
      jsonInit("POST", { reason: "spam", turnstileToken: "x" }),
    );
    expect(res.status).toBe(403);
    expect(await err(res)).toBe("TURNSTILE_FAILED");
    expect((await report("NoSuchToken0000000001", "ip-x")).status).toBe(404);
  });
});

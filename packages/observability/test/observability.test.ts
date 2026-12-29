import type { GlobalUsage, SystemConfigEntry } from "@vt/contracts";
import { createRecordingSink, fixedClock } from "@vt/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAnalyticsSink, createGuardrailService, createLogger, queryAnalytics30d, redact } from "../src";

afterEach(() => vi.restoreAllMocks());

describe("logger redaction", () => {
  it("redacts sensitive keys, tickets and secret URL paths deeply", () => {
    const out = JSON.stringify(
      redact({
        authorization: "Bearer abc.def",
        cookie: "__Host-vt_session=xyz",
        nested: { shareToken: "AAAAAAAAAAAAAAAAAAAAAA", deleteToken: "d", ok: 1 },
        path: "/s/AAAAAAAAAAAAAAAAAAAAAA?x=1",
        msg: "GET /dl/v1.k1.eyJ4Ijox.mac123 and /t/v1.k1.p.m/trace.json.gz and /t/tr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        list: [
          "/s/tok123",
          "/api/v1/share/tr_AAAAAAAAAAAAAAAAAAA/report",
          "/api/v1/traces/tr_1/share/rotate",
        ],
      }),
    );
    expect(out).not.toContain("AAAAAAAAAAAAAAAAAAAAAA");
    expect(out).not.toContain("abc.def");
    expect(out).not.toContain("eyJ4Ijox");
    expect(out).not.toContain("tok123");
    expect(out).toContain("/s/[redacted]");
    expect(out).toContain("/api/v1/share/[redacted]/report");
    expect(out).toContain("/api/v1/traces/tr_1/share/rotate");
    expect(out).toContain("/t/[redacted]/trace.json.gz");
    expect(out).not.toContain("v1.k1.p.m");
    expect(out).toContain('"ok":1');
    expect(out).toContain("/t/tr_01ARZ3NDEKTSV4RRFFQ69G5FAV");
  });

  it("redacts personal access tokens wherever they appear", () => {
    const secret = `vt_pat_${"A".repeat(43)}`;
    const out = JSON.stringify(redact({ msg: `bad header ${secret}`, nested: [`x=${secret}&y=1`] }));
    expect(out).not.toContain(secret);
    expect(out).toContain("x=[redacted]&y=1");
    const named = Object.assign(new Error("boom"), { name: secret });
    expect(JSON.stringify(redact({ [secret]: 1, err: named }))).not.toContain(secret);
    expect(redact("GET /api/v1/share/AAAAAAAAAAAAAAAAAAAAAA/report failed")).toBe(
      "GET /api/v1/share/[redacted]/report failed",
    );
    // Only `/t/tr_<id>` is a public route; a share token that happens to start with `tr_` is still a secret.
    expect(
      redact("/s/tr_AAAAAAAAAAAAAAAAAAA /api/v1/share/tr_AAAAAAAAAAAAAAAAAAA /t/tr_AAAAAAAAAAAAAAAAAAA"),
    ).toBe("/s/[redacted] /api/v1/share/[redacted] /t/tr_AAAAAAAAAAAAAAAAAAA");
  });

  it("createLogger writes one redacted JSON line", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    createLogger({ base: { service: "api" }, now: () => 5 }).log("warn", "hit /s/secrettoken", {
      ticket: "v1.a.b.c",
    });
    expect(spy).toHaveBeenCalledOnce();
    const line = JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line).toMatchObject({
      service: "api",
      level: "warn",
      ts: 5,
      msg: "hit /s/[redacted]",
      ticket: "[redacted]",
    });
  });
});

describe("analytics sink", () => {
  it("writes the documented column layout and never throws", () => {
    const points: unknown[] = [];
    const dataset: AnalyticsEngineDataset = { writeDataPoint: (p) => void points.push(p) };
    const rec = createRecordingSink();
    const sink = createAnalyticsSink({ dataset, logger: { log: rec.log } });
    sink.track({
      type: "upload_completed",
      actorHash: "h",
      traceId: "tr_1",
      country: "DE",
      detail: "d",
      bytes: 5,
      durationMs: 7,
    });
    expect(points[0]).toEqual({
      blobs: ["upload_completed", "h", "tr_1", "DE", "d"],
      doubles: [5, 7],
      indexes: ["upload_completed"],
    });
    const throwing = createAnalyticsSink({
      dataset: {
        writeDataPoint: () => {
          throw new Error("boom");
        },
      },
      logger: { log: rec.log },
    });
    expect(() => throwing.track({ type: "error_5xx" })).not.toThrow();
    expect(rec.logs[0]?.msg).toBe("analytics_write_failed");
    expect(() =>
      createAnalyticsSink({ dataset: undefined, logger: rec }).track({ type: "trace_viewed" }),
    ).not.toThrow();
  });
});

describe("queryAnalytics30d", () => {
  it("returns null when unconfigured or failing", async () => {
    expect(await queryAnalytics30d({ accountId: undefined, apiToken: "t" })).toBeNull();
    const bad = async () => new Response("no", { status: 500 });
    expect(await queryAnalytics30d({ accountId: "acc1", apiToken: "t", fetch: bad })).toBeNull();
    const throws = async (): Promise<Response> => {
      throw new Error("net");
    };
    expect(await queryAnalytics30d({ accountId: "acc1", apiToken: "t", fetch: throws })).toBeNull();
  });

  it("posts SQL to the account endpoint and maps rows", async () => {
    let seen: { url: string; auth: string | null; body: string } | undefined;
    const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
      seen = {
        url: String(input),
        auth: new Headers(init?.headers).get("Authorization"),
        body: String(init?.body),
      };
      return Response.json({
        data: [
          { day: "2026-12-21", uploads: "3", views: 10, errors: 1, actors: 4, has_empty_actor: 1 },
          { day: "bogus", uploads: 1 },
        ],
      });
    };
    const rows = await queryAnalytics30d({ accountId: "acc1", apiToken: "tok", fetch: fake });
    expect(rows).toEqual([{ day: "2026-12-21", uploads: 3, views: 10, dau: 3, errors: 1 }]);
    expect(seen?.url).toBe("https://api.cloudflare.com/client/v4/accounts/acc1/analytics_engine/sql");
    expect(seen?.auth).toBe("Bearer tok");
    expect(seen?.body).toContain("upload_completed");
  });
});

function guardrailHarness(unpaid: Omit<GlobalUsage, "paidStorageBytes">, stored?: unknown) {
  const usage: GlobalUsage = { paidStorageBytes: 0, ...unpaid };
  let config: SystemConfigEntry | null = stored === undefined ? null : { value: stored, updatedAt: 0 };
  const clock = fixedClock();
  const svc = createGuardrailService({
    traces: { getGlobalUsage: async () => usage },
    moderation: {
      getSystemConfig: async () => config,
      setSystemConfig: async (_k, value, now) => {
        config = { value, updatedAt: now };
      },
    },
    env: { GUARDRAIL_MAX_STORAGE_GB: "1", GUARDRAIL_MAX_DAILY_UPLOADS: "10" },
    now: clock,
  });
  return { svc, config: () => config };
}

describe("guardrail service", () => {
  it("auto mode trips on storage or daily uploads using env defaults", async () => {
    expect(await guardrailHarness({ storageBytes: 1, dailyUploads: 9 }).svc.isUploadBlocked()).toBe(false);
    expect(await guardrailHarness({ storageBytes: 1024 ** 3, dailyUploads: 0 }).svc.isUploadBlocked()).toBe(
      true,
    );
    expect(await guardrailHarness({ storageBytes: 0, dailyUploads: 10 }).svc.isUploadBlocked()).toBe(true);
  });

  it("thresholds never block a paid upload, but force_on blocks everyone", async () => {
    const over = { storageBytes: 1024 ** 3, dailyUploads: 10 };
    expect(await guardrailHarness(over).svc.isUploadBlocked({ paid: true })).toBe(false);
    expect(await guardrailHarness(over).svc.isUploadBlocked({ paid: false })).toBe(true);
    expect(await guardrailHarness(over, { mode: "force_on" }).svc.isUploadBlocked({ paid: true })).toBe(true);
  });

  it("force modes override and stored config overrides env; malformed JSON degrades to auto", async () => {
    const usage = { storageBytes: 0, dailyUploads: 0 };
    expect(await guardrailHarness(usage, { mode: "force_on" }).svc.isUploadBlocked()).toBe(true);
    const off = guardrailHarness({ storageBytes: 1024 ** 4, dailyUploads: 99 }, { mode: "force_off" });
    expect(await off.svc.isUploadBlocked()).toBe(false);
    const big = guardrailHarness(
      { storageBytes: 2 * 1024 ** 3, dailyUploads: 0 },
      { mode: "auto", maxStorageGb: 5 },
    );
    expect((await big.svc.getStatus()).tripped).toBe(false);
    const junk = guardrailHarness(usage, { mode: 42, maxStorageGb: -1, maxDailyUploads: "x" });
    expect(await junk.svc.getStatus()).toMatchObject({
      mode: "auto",
      maxStorageGb: 1,
      maxDailyUploads: 10,
      tripped: false,
    });
  });

  it("update persists mode and keeps previous thresholds when omitted", async () => {
    const h = guardrailHarness({ storageBytes: 0, dailyUploads: 0 }, { mode: "auto", maxStorageGb: 7 });
    const st = await h.svc.update({ mode: "force_on", maxDailyUploads: 3 });
    expect(st).toMatchObject({ mode: "force_on", tripped: true, maxStorageGb: 7, maxDailyUploads: 3 });
    expect(h.config()?.value).toEqual({ mode: "force_on", maxStorageGb: 7, maxDailyUploads: 3 });
  });
});

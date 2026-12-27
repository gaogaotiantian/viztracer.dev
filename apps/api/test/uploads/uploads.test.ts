import { env } from "cloudflare:workers";
import {
  actorKeyForIp,
  actorKeyForUser,
  normalizeIpPrefix,
  PENDING_UPLOAD_TTL_MS,
  sha256Hex,
  TIER_LIMITS,
  UploadResponseSchema,
  utcDay,
} from "@vt/contracts";
import {
  alwaysFalseTurnstile,
  anonymousAuth,
  corruptGzip,
  generatorToStream,
  gunzipText,
  gzip,
  gzipBombBytes,
  gzipStream,
  nonTraceGzip,
  readAll,
  seedDailyCounter,
  seedTrace,
  seedUser,
  smallTraceV2,
  userAuth,
} from "@vt/test-fixtures";
import { beforeEach, describe, expect, it } from "vitest";
import { stubGuardrail } from "../harness";
import { makeUploadApp, putUpload, r2Keys, resetStorage, traceRows, validTraceBytes } from "./helpers";

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

beforeEach(resetStorage);

describe("registered upload", () => {
  it("happy path: active row, exact R2 bytes, counters and 201 body", async () => {
    const uid = await seedUser(env.DB);
    const t = makeUploadApp({ auth: userAuth({ id: uid }) });
    const bytes = await validTraceBytes();
    const res = await putUpload(t, bytes);
    expect(res.status).toBe(201);
    const body = UploadResponseSchema.parse(await res.json());
    expect(body.anonDeleteToken).toBeNull();
    expect(body.shareUrl).toBeNull();
    expect(body.viewUrl).toBe(`https://app.test/t/${body.trace.id}`);
    expect(body.trace.visibility).toBe("private");

    const rows = await traceRows();
    expect(rows).toEqual([{ id: body.trace.id, state: "active" }]);
    const obj = await env.TRACE_BUCKET.get(`traces/${body.trace.id}.json.gz`);
    expect(obj?.httpMetadata?.contentType).toBe("application/gzip");
    expect(await gunzipText(new Uint8Array((await obj?.arrayBuffer()) ?? new ArrayBuffer(0)))).toBe(
      smallTraceV2(),
    );
    const profile = await env.DB.prepare(
      "SELECT quota_used_bytes AS b, quota_trace_count AS c FROM user_profiles WHERE user_id=?",
    )
      .bind(uid)
      .first<{ b: number; c: number }>();
    expect(profile).toEqual({ b: bytes.byteLength, c: 1 });
    const counter = await env.DB.prepare("SELECT count FROM daily_upload_counters WHERE actor_key=?")
      .bind(actorKeyForUser(uid))
      .first<{ count: number }>();
    expect(counter?.count).toBe(1);
    expect(t.sink.events.map((e) => e.type)).toEqual(["upload_completed"]);
  });

  it("rejects suspended and deleting accounts before touching storage", async () => {
    const t1 = makeUploadApp({ auth: userAuth({ status: "suspended" }) });
    const r1 = await putUpload(t1, await validTraceBytes());
    expect([r1.status, await errorCode(r1)]).toEqual([403, "ACCOUNT_SUSPENDED"]);
    const t2 = makeUploadApp({ auth: userAuth({ status: "deleting" }) });
    const r2 = await putUpload(t2, await validTraceBytes());
    expect([r2.status, await errorCode(r2)]).toEqual([409, "ACCOUNT_DELETING"]);
    expect(await traceRows()).toEqual([]);
  });

  it("quota-rejected upload commits zero rows and zero R2 objects", async () => {
    const uid = await seedUser(env.DB, { quotaTraceCount: 25 });
    for (let i = 0; i < 25; i++) await seedTrace(env.DB, { ownerId: uid });
    const t = makeUploadApp({ auth: userAuth({ id: uid }) });
    const res = await putUpload(t, await validTraceBytes());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: {
        code: "QUOTA_EXCEEDED",
        message: "Trace limit reached (25 / 25 traces)",
        details: { limit: "traces", used: 25, max: 25 },
      },
    });
    expect(await traceRows()).toHaveLength(25);
    expect(await r2Keys()).toEqual([]);
    expect(t.sink.events).toMatchObject([{ type: "upload_rejected", detail: "QUOTA_EXCEEDED" }]);
  });

  it("reports storage usage when the incoming upload exceeds the byte quota", async () => {
    const max = TIER_LIMITS.free.maxTotalBytes ?? 0;
    const used = max - 1;
    const uid = await seedUser(env.DB);
    await seedTrace(env.DB, { ownerId: uid, state: "pending", compressedBytes: used });
    const res = await putUpload(makeUploadApp({ auth: userAuth({ id: uid }) }), await validTraceBytes());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: { code: "QUOTA_EXCEEDED", details: { limit: "storage", used, max } },
    });
  });

  it("two parallel uploads racing the last quota slot: exactly one wins", async () => {
    const uid = await seedUser(env.DB, { quotaTraceCount: 24 });
    for (let i = 0; i < 24; i++) await seedTrace(env.DB, { ownerId: uid });
    const t = makeUploadApp({ auth: userAuth({ id: uid }) });
    const bytes = await validTraceBytes();
    const [a, b] = await Promise.all([putUpload(t, bytes), putUpload(t, bytes)]);
    expect([a.status, b.status].sort()).toEqual([201, 403]);
    expect(await traceRows()).toHaveLength(25);
    expect(await r2Keys()).toHaveLength(1);
  });

  it("two parallel uploads racing the daily cap: exactly one wins", async () => {
    const uid = await seedUser(env.DB);
    await seedDailyCounter(env.DB, actorKeyForUser(uid), utcDay(Date.parse("2026-12-22T00:00:00Z")), 14);
    const t = makeUploadApp({ auth: userAuth({ id: uid }) });
    const bytes = await validTraceBytes();
    const rs = await Promise.all([putUpload(t, bytes), putUpload(t, bytes)]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 429]);
    expect(await traceRows()).toHaveLength(1);
  });
});

describe("anonymous upload", () => {
  const anon = () => anonymousAuth({ ipPrefixHash: "a".repeat(64) });

  it("happy path: unlisted link, share token, one-time delete token stored hashed", async () => {
    const t = makeUploadApp({ auth: anon() });
    const res = await putUpload(t, await validTraceBytes(), { turnstile: "tok" });
    expect(res.status).toBe(201);
    const body = UploadResponseSchema.parse(await res.json());
    expect(body.trace.visibility).toBe("unlisted_link");
    expect(body.shareUrl).toMatch(/^https:\/\/app\.test\/s\/[A-Za-z0-9_-]{22}$/);
    expect(body.viewUrl).toBe(body.shareUrl);
    expect(body.anonDeleteToken).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const row = await env.DB.prepare(
      "SELECT state, r2_key, actor_key, anon_delete_hash, owner_id FROM traces",
    ).first<Record<string, string | null>>();
    expect(row).toEqual({
      state: "active",
      r2_key: `anon/${body.trace.id}.json.gz`,
      actor_key: actorKeyForIp("a".repeat(64)),
      anon_delete_hash: await sha256Hex(body.anonDeleteToken ?? ""),
      owner_id: null,
    });
    expect(await r2Keys()).toEqual([`anon/${body.trace.id}.json.gz`]);
    expect(JSON.stringify(t.sink.events)).not.toContain(body.anonDeleteToken);
  });

  it("requires a valid Turnstile token (no bypass)", async () => {
    const bytes = await validTraceBytes();
    const missing = await putUpload(makeUploadApp({ auth: anon() }), bytes);
    expect([missing.status, await errorCode(missing)]).toEqual([403, "TURNSTILE_FAILED"]);
    const failing = await putUpload(
      makeUploadApp({ auth: anon(), services: { turnstile: alwaysFalseTurnstile() } }),
      bytes,
      {
        turnstile: "tok",
      },
    );
    expect([failing.status, await errorCode(failing)]).toEqual([403, "TURNSTILE_FAILED"]);
    const bypass = await putUpload(
      makeUploadApp({ auth: anon(), services: { turnstile: alwaysFalseTurnstile() } }),
      bytes,
      {
        headers: { "X-Turnstile-Bypass": "1" },
      },
    );
    expect(bypass.status).toBe(403);
    expect(await traceRows()).toEqual([]);
  });

  it("IPv6 addresses in one /64 share the daily cap of 3", async () => {
    const salt = "salt";
    const hashFor = async (ip: string) => sha256Hex(`${normalizeIpPrefix(ip)}${salt}2026-12-22`);
    const bytes = await validTraceBytes();
    const statuses: number[] = [];
    for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2:ffff::9", "2001:db8:1:2::3", "2001:db8:1:2::4"]) {
      const t = makeUploadApp({ auth: anonymousAuth({ ipPrefixHash: await hashFor(ip) }) });
      statuses.push((await putUpload(t, bytes, { turnstile: "tok" })).status);
    }
    expect(statuses).toEqual([201, 201, 201, 429]);
    const other = makeUploadApp({ auth: anonymousAuth({ ipPrefixHash: await hashFor("2001:db8:1:3::1") }) });
    expect((await putUpload(other, bytes, { turnstile: "tok" })).status).toBe(201);
  });
});

describe("pre-checks and validation failures", () => {
  const anon = () => anonymousAuth({ ipPrefixHash: "b".repeat(64) });

  it("oversize Content-Length -> 413 FILE_TOO_LARGE without reading the body", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        if (pulls >= 1000) c.close();
        else c.enqueue(new Uint8Array(1024));
      },
    });
    const t = makeUploadApp({ auth: anon() });
    const res = await putUpload(t, await validTraceBytes(), {
      turnstile: "tok",
      contentLength: 10 * 1024 * 1024 + 1,
      body,
    });
    expect([res.status, await errorCode(res)]).toEqual([413, "FILE_TOO_LARGE"]);
    expect(pulls).toBeLessThan(100); // body never drained
    expect(await traceRows()).toEqual([]);
  });

  it("enforces the anonymous raw cap while accepting the same compressed trace for free accounts", async () => {
    // Valid JSON, generated a chunk at a time; no large raw allocation or committed fixture.
    function* trace() {
      const prefix = '{"traceEvents":[';
      const suffix = "]}";
      const block = " ".repeat(1024 * 1024);
      yield prefix;
      let remaining = TIER_LIMITS.anonymous.maxRawBytes + 1 - prefix.length - suffix.length;
      while (remaining > 0) {
        const chunk = block.slice(0, remaining);
        yield chunk;
        remaining -= chunk.length;
      }
      yield suffix;
    }
    const bytes = await readAll(gzipStream(generatorToStream(trace())));
    expect(bytes.byteLength).toBeLessThan(TIER_LIMITS.anonymous.maxCompressedBytes);
    const anonymous = await putUpload(makeUploadApp({ auth: anon() }), bytes, { turnstile: "tok" });
    expect(anonymous.status).toBe(413);
    expect(await anonymous.json()).toMatchObject({
      error: {
        code: "DECOMPRESSION_LIMIT_EXCEEDED",
        message: "This trace is larger than the 50 MB limit for uncompressed traces.",
      },
    });
    expect(await traceRows()).toEqual([]);
    expect(await r2Keys()).toEqual([]);

    const uid = await seedUser(env.DB);
    const registered = await putUpload(makeUploadApp({ auth: userAuth({ id: uid }) }), bytes);
    expect(registered.status).toBe(201);
    expect((await traceRows()).map((row) => row.state)).toEqual(["active"]);
    expect(await r2Keys()).toHaveLength(1);
  });

  it("rejects a missing or zero Content-Length, bad sha header and meta", async () => {
    const t = makeUploadApp({ auth: userAuth() });
    const bytes = await validTraceBytes();
    expect((await putUpload(t, bytes, { contentLength: 0 })).status).toBe(400);
    expect((await putUpload(t, bytes, { sha: "ABC" })).status).toBe(400);
    expect((await putUpload(t, bytes, { headers: { "X-Trace-Meta": "!!!" } })).status).toBe(400);
  });

  it("guardrail -> 503, blocked hash -> 451", async () => {
    const bytes = await validTraceBytes();
    const g = makeUploadApp({ auth: userAuth(), services: { guardrail: stubGuardrail(true) } });
    const r = await putUpload(g, bytes);
    expect([r.status, await errorCode(r)]).toEqual([503, "GUARDRAIL_ACTIVE"]);

    const t = makeUploadApp({ auth: userAuth() });
    await t.services.moderation.blockHash({
      sha256: await sha256Hex(bytes),
      reason: "test",
      reportedTraceId: null,
      blockedBy: "admin",
      now: Date.now(),
    });
    const r2 = await putUpload(t, bytes);
    expect([r2.status, await errorCode(r2)]).toEqual([451, "BLOCKED_HASH"]);
    expect(await traceRows()).toEqual([]);
  });

  it("viewer-origin requests are rejected as CSRF", async () => {
    const t = makeUploadApp({ auth: userAuth() });
    const res = await putUpload(t, await validTraceBytes(), {
      headers: { Origin: "https://viewer.app.test" },
    });
    expect([res.status, await errorCode(res)]).toEqual([403, "INVALID_ORIGIN"]);
  });

  it("retains a pending row when a committed invalid upload cannot be deleted", async () => {
    const uid = await seedUser(env.DB);
    const app = makeUploadApp({ auth: userAuth({ id: uid }) });
    const bytes = await nonTraceGzip();
    const underlying = env.TRACE_BUCKET;
    const wrapped = new Proxy(underlying, {
      get(target, prop) {
        if (prop === "put") return async (key: string) => underlying.put(key, bytes);
        if (prop === "delete")
          return async () => {
            throw new Error("R2 unavailable");
          };
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const t = {
      ...app,
      request: (path: string, init?: RequestInit) => app.request(path, init, { TRACE_BUCKET: wrapped }),
    };
    const res = await putUpload(t, bytes);
    expect([res.status, await errorCode(res)]).toEqual([400, "INVALID_TRACE_JSON"]);
    const [row] = await traceRows();
    expect(row?.state).toBe("pending");
    expect(await r2Keys()).toEqual([`traces/${row?.id}.json.gz`]);
  });

  it("rejects and cleans up an upload that becomes stale before activation", async () => {
    const uid = await seedUser(env.DB);
    let now = Date.now();
    const app = makeUploadApp({ auth: userAuth({ id: uid }), services: { now: () => now } });
    const underlying = env.TRACE_BUCKET;
    const wrapped = new Proxy(underlying, {
      get(target, prop) {
        if (prop === "put")
          return async (...args: Parameters<R2Bucket["put"]>) => {
            const result = await underlying.put(...args);
            now += PENDING_UPLOAD_TTL_MS + 1;
            return result;
          };
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const t = {
      ...app,
      request: (path: string, init?: RequestInit) => app.request(path, init, { TRACE_BUCKET: wrapped }),
    };
    const res = await putUpload(t, await validTraceBytes());
    expect([res.status, await errorCode(res)]).toEqual([500, "INTERNAL_ERROR"]);
    expect((await traceRows()).map((row) => row.state)).toEqual(["pending"]);
    expect(await r2Keys()).toEqual([]);
  });

  it("sha256 mismatch -> 400 CHECKSUM_MISMATCH, pending row removed, no R2 object", async () => {
    const uid = await seedUser(env.DB);
    const t = makeUploadApp({ auth: userAuth({ id: uid }) });
    const res = await putUpload(t, await validTraceBytes(), { sha: "0".repeat(64) });
    expect([res.status, await errorCode(res)]).toEqual([400, "CHECKSUM_MISMATCH"]);
    expect(await traceRows()).toEqual([]);
    expect(await r2Keys()).toEqual([]);
  });

  it.each([
    ["gzip bomb", async () => gzipBombBytes(), 413, "DECOMPRESSION_LIMIT_EXCEEDED"],
    ["non-trace gzip", async () => nonTraceGzip(), 400, "INVALID_TRACE_JSON"],
    ["corrupt gzip", async () => corruptGzip(), 400, "INVALID_GZIP"],
    [
      "not gzip",
      async () => new TextEncoder().encode("plain text, definitely not gzip"),
      400,
      "INVALID_GZIP",
    ],
    ["empty trace", async () => gzip(""), 400, "INVALID_TRACE_JSON"],
  ] as const)(
    "%s -> %i %s with no pending row and no R2 object",
    async (_name, make, status, code) => {
      const uid = await seedUser(env.DB);
      const t = makeUploadApp({ auth: userAuth({ id: uid }) });
      const res = await putUpload(t, await make());
      expect([res.status, await errorCode(res)]).toEqual([status, code]);
      expect(await traceRows()).toEqual([]);
      expect(await r2Keys()).toEqual([]);
      expect(t.sink.events).toMatchObject([{ type: "upload_rejected", detail: code }]);
      // the failed attempt freed its slot: a valid upload still works
      expect((await putUpload(t, await validTraceBytes())).status).toBe(201);
    },
    60_000,
  );
});

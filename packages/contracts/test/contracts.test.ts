import { describe, expect, it } from "vitest";
import {
  ApiError,
  ApiErrorSchema,
  approxRawBytes,
  base64UrlDecode,
  base64UrlEncode,
  CreateApiTokenRequestSchema,
  compareSemver,
  createApiClient,
  decodeUploadMeta,
  ERROR_HTTP_STATUS,
  ErrorCodeSchema,
  encodeUploadMeta,
  isScrubSupportedVersion,
  ListTracesQuerySchema,
  newId,
  normalizeIpPrefix,
  r2KeyFor,
  randomToken,
  sha256Hex,
  TIER_LIMITS,
  TicketPayloadSchema,
  toErrorBody,
  UploadHeaderMetaSchema,
  utcDay,
  utcHour,
} from "../src/index";

describe("schemas", () => {
  it("applies UploadHeaderMeta defaults and bounds", () => {
    const ok = UploadHeaderMetaSchema.parse({ title: "  hi ", hasSourceCode: false, isScrubbed: true });
    expect(ok).toEqual({
      title: "hi",
      description: "",
      tags: [],
      hasSourceCode: false,
      isScrubbed: true,
      summary: {},
    });
    expect(
      UploadHeaderMetaSchema.safeParse({ title: "", hasSourceCode: false, isScrubbed: false }).success,
    ).toBe(false);
    expect(
      UploadHeaderMetaSchema.safeParse({ title: "x".repeat(121), hasSourceCode: false, isScrubbed: false })
        .success,
    ).toBe(false);
    const tags = Array.from({ length: 11 }, (_, i) => `t${i}`);
    expect(
      UploadHeaderMetaSchema.safeParse({ title: "a", tags, hasSourceCode: false, isScrubbed: false }).success,
    ).toBe(false);
    expect(
      UploadHeaderMetaSchema.safeParse({
        title: "a",
        hasSourceCode: false,
        isScrubbed: false,
        summary: { eventCount: 500_000_001 },
      }).success,
    ).toBe(false);
  });

  it("access token names reject control and text-direction characters but keep ordinary unicode", () => {
    const parse = (name: string) =>
      CreateApiTokenRequestSchema.safeParse({ userId: "user_1", name, scopes: ["traces:read"] });
    expect(parse("  CI – büro 😀 ")).toMatchObject({
      success: true,
      data: { name: "CI – büro 😀", expiresInDays: 90 },
    });
    for (const bad of [
      "a\u001b[31mb",
      "a\tb",
      "a\nb",
      "a\u0000b",
      "\u202Eevil",
      "a\u2066b",
      "a\u200Fb",
      "a\u2028b",
    ]) {
      expect(parse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("coerces list query and caps limit", () => {
    expect(ListTracesQuerySchema.parse({ limit: "10" }).limit).toBe(10);
    expect(ListTracesQuerySchema.parse({}).sort).toBe("created_desc");
    expect(ListTracesQuerySchema.safeParse({ limit: "51" }).success).toBe(false);
  });

  it("ticket payload key regex only accepts anon/ and traces/ keys", () => {
    const base = { v: 1, tid: "tr_0123456789ABCDEF", act: "view", exp: 1 };
    expect(TicketPayloadSchema.safeParse({ ...base, key: "anon/tr_0123456789ABCDEF.json.gz" }).success).toBe(
      true,
    );
    expect(
      TicketPayloadSchema.safeParse({ ...base, key: "quarantine/tr_0123456789ABCDEF.json.gz" }).success,
    ).toBe(false);
    expect(TicketPayloadSchema.safeParse({ ...base, key: "traces/../x.json.gz" }).success).toBe(false);
  });

  it("every error code has an HTTP status and the envelope validates", () => {
    for (const code of ErrorCodeSchema.options) expect(ERROR_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
    expect(new ApiError("QUOTA_EXCEEDED").status).toBe(403);
    expect(ApiErrorSchema.safeParse(toErrorBody("NOT_FOUND", "nope", "req1", { a: 1 })).success).toBe(true);
  });
});

describe("tier limits", () => {
  it("follow one rule: the compressed size is the tier limit, and the storage safety cap stays out of the way", () => {
    const MiB = 1024 * 1024;
    expect(
      (["anonymous", "free", "pro"] as const).map((tier) => TIER_LIMITS[tier].maxCompressedBytes / MiB),
    ).toEqual([5, 20, 50]);
    for (const limits of Object.values(TIER_LIMITS)) {
      // One raw-size ceiling for every tier; the size users are shown stays under it.
      expect(limits.maxRawBytes).toBe(512 * MiB);
      expect(approxRawBytes(limits)).toBe(10 * limits.maxCompressedBytes);
      if (limits.maxStoredTraces !== null) {
        // The trace count is always the limit users meet first; storage is only a safety cap.
        expect(limits.maxTotalBytes).toBe(100 * 1024 * MiB);
        expect(limits.maxTotalBytes).toBeGreaterThanOrEqual(
          limits.maxStoredTraces * limits.maxCompressedBytes,
        );
      }
    }
  });
});

describe("helpers", () => {
  it("utcDay / utcHour", () => {
    const ms = Date.UTC(2026, 11, 22, 7, 59, 59);
    expect(utcDay(ms)).toBe("2026-12-22");
    expect(utcHour(ms)).toBe("2026-12-22T07");
  });

  it("normalizeIpPrefix", () => {
    expect(normalizeIpPrefix("203.0.113.9")).toBe("203.0.113.9/32");
    expect(normalizeIpPrefix("::ffff:203.0.113.9")).toBe("203.0.113.9/32");
    expect(normalizeIpPrefix("::ffff:cb00:7109")).toBe("203.0.113.9/32");
    expect(normalizeIpPrefix("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(normalizeIpPrefix("2001:0DB8:0001:0002::1")).toBe("2001:db8:1:2::/64");
    expect(normalizeIpPrefix("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(normalizeIpPrefix("::1")).toBe("0:0:0:0::/64");
    expect(normalizeIpPrefix("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(normalizeIpPrefix("not an ip")).toBe("unknown");
    expect(normalizeIpPrefix(null)).toBe("unknown");
    expect(normalizeIpPrefix("1:2:3:4:5:6:7:8:9")).toBe("unknown");
  });

  it("semver gate", () => {
    expect(compareSemver("2.0.0", "1.1.1")).toBe(1);
    expect(compareSemver("2.0", "2.0.0")).toBe(0);
    expect(compareSemver("2.0.0rc1", "2.0.0")).toBe(-1);
    expect(compareSemver("2.0.0+local", "2.0.0")).toBe(0);
    expect(compareSemver("2.0.0.post1", "2.0.0")).toBe(1);
    expect(compareSemver("2.0.0.post1", "2.0.0.post10")).toBe(-1);
    expect(compareSemver("2.0.0.post1", "2.0.1rc1")).toBe(-1);
    expect(isScrubSupportedVersion("2.0.0.post1")).toBe(true);
    expect(isScrubSupportedVersion("2.0.0rc1.post1")).toBe(false);
    expect(isScrubSupportedVersion("2.0.0")).toBe(true);
    expect(isScrubSupportedVersion("2.10.1")).toBe(true);
    expect(isScrubSupportedVersion("1.1.1")).toBe(false);
    expect(isScrubSupportedVersion("2.0.0.dev3")).toBe(false);
    expect(isScrubSupportedVersion("2.1.0rc1")).toBe(true);
    expect(isScrubSupportedVersion("garbage")).toBe(false);
    expect(isScrubSupportedVersion(null)).toBe(false);
  });

  it("base64url, tokens, ids, hashes, keys", async () => {
    const bytes = new Uint8Array([251, 255, 254, 0, 1]);
    const enc = base64UrlEncode(bytes);
    expect(enc).not.toMatch(/[+/=]/);
    expect(Array.from(base64UrlDecode(enc))).toEqual(Array.from(bytes));
    expect(() => base64UrlDecode("a+b")).toThrow();
    expect(randomToken()).toHaveLength(22);
    const id = newId("tr");
    expect(id).toMatch(/^tr_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(TicketPayloadSchema.shape.key.safeParse(r2KeyFor("anon", id)).success).toBe(true);
    expect(r2KeyFor("quarantine", id)).toBe(`quarantine/${id}.json.gz`);
    expect(() => r2KeyFor("anon", "../x")).toThrow();
    expect(newId("tr", 1000) < newId("tr", 2_000_000)).toBe(true);
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("upload meta header round-trips (UTF-8) and rejects garbage", () => {
    const h = encodeUploadMeta({ title: "计算 ✓", hasSourceCode: true, isScrubbed: false, tags: ["a"] });
    expect(decodeUploadMeta(h).title).toBe("计算 ✓");
    expect(() => decodeUploadMeta("!!!")).toThrow(ApiError);
    expect(() => decodeUploadMeta(base64UrlEncode(new TextEncoder().encode('{"title":""}')))).toThrow(
      ApiError,
    );
    expect(() => decodeUploadMeta(null)).toThrow(ApiError);
  });
});

describe("api client", () => {
  it("parses error envelopes into ApiClientError and sends upload headers", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const fake: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response(JSON.stringify(toErrorBody("RATE_LIMITED", "slow down", "r1")), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    };
    const client = createApiClient({ baseUrl: "https://app.test/", fetch: fake });
    const err = await client
      .upload({
        blob: new Blob(["x"]),
        meta: { title: "t", hasSourceCode: false, isScrubbed: false },
        sha256: "ab",
        turnstileToken: "tok",
      })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "ApiClientError", code: "RATE_LIMITED", status: 429, requestId: "r1" });
    expect(seen[0]?.url).toBe("https://app.test/api/v1/uploads");
    expect(seen[0]?.headers.get("x-turnstile-token")).toBe("tok");
    expect(seen[0]?.headers.get("content-type")).toBe("application/gzip");
    expect(seen[0]?.headers.get("x-trace-sha256")).toBe("ab");
  });
});

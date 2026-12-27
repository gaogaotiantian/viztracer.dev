import { env } from "cloudflare:test";
import { buildViewUrl } from "@vt/contracts";
import type { ViewerEnv } from "@vt/contracts/env";
import { createTicketService } from "@vt/storage";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src";

const APP = "https://app.example.test";
const KEYS = "k1:viewer-test-secret-0123456789abcdef";
const DEFAULT_CSP = "default-src 'none'; frame-ancestors 'none'";
const VERSION = "v59.1-4f100e932";
const TID = "tr_0123456789ABCDEFG";
const KEY = `traces/${TID}.json.gz`;
const GZ = new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3]);
const ETAG = '"asset-v1"';

const FILES: Record<string, { body: string; type: string }> = {
  "/embed": {
    body: '<!doctype html><meta name="vt-app-origin" content=""><script src="/embed.js" defer></script>',
    type: "text/html",
  },
  "/embed.js": { body: "// embed", type: "text/javascript" },
  "/embed.css": { body: "body{}", type: "text/css" },
  "/perfetto/": { body: "<html>perfetto</html>", type: "text/html" },
  "/perfetto/index.html": { body: "<html>perfetto</html>", type: "text/html" },
  "/perfetto/service_worker.js": { body: "// sw", type: "text/javascript" },
  "/perfetto/LICENSE": { body: "license", type: "text/plain" },
  "/perfetto/NOTICE.txt": { body: "notice", type: "text/plain" },
  "/perfetto/trace_processor": { body: "#!/usr/bin/env python3", type: "text/plain" },
  [`/perfetto/${VERSION}/frontend_bundle.js`]: { body: "// bundle", type: "text/javascript" },
  [`/perfetto/${VERSION}/assets/catapult_trace_viewer.html`]: { body: "<html>old</html>", type: "text/html" },
  // A hostile upstream must never be able to set cookies through the viewer.
  [`/perfetto/${VERSION}/assets/cookie.js`]: { body: "// c", type: "text/javascript" },
};

const ASSETS = {
  async fetch(input: RequestInfo | URL): Promise<Response> {
    const request = input instanceof Request ? input : new Request(input);
    const file = FILES[new URL(request.url).pathname];
    if (!file) return new Response("nope", { status: 404 });
    const headers = new Headers({ "Content-Type": file.type, "Set-Cookie": "leak=1", ETag: ETAG });
    if (request.headers.get("If-None-Match") === ETAG) return new Response(null, { status: 304, headers });
    return new Response(file.body, { headers });
  },
} as unknown as Fetcher;

const analytics = { writeDataPoint: vi.fn() } as unknown as AnalyticsEngineDataset;

function makeEnv(): ViewerEnv {
  return {
    TRACE_BUCKET: env.TRACE_BUCKET,
    ASSETS,
    ANALYTICS: analytics,
    APP_ORIGIN: APP,
    VIEWER_ORIGIN: "https://viewer.example.test",
    TICKET_HMAC_KEYS: KEYS,
  };
}

function call(path: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(`https://viewer.example.test${path}`, init), makeEnv());
}

async function ticket(act: "view" | "download", fn?: string, expOffset = 300): Promise<string> {
  return createTicketService(KEYS).sign({
    tid: TID,
    key: KEY,
    act,
    fn,
    exp: Math.floor(Date.now() / 1000) + expOffset,
  });
}

function expectDefaults(res: Response): void {
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(res.headers.get("Strict-Transport-Security")).toBe("max-age=31536000; includeSubDomains");
  expect(res.headers.get("Content-Security-Policy")).toBeTruthy();
  expect(res.headers.has("Set-Cookie")).toBe(false);
}

beforeAll(async () => {
  await env.TRACE_BUCKET.put(KEY, GZ);
});

describe("default headers", () => {
  it("applies the default CSP to 404, unknown, wrong-method and traversal-ish paths", async () => {
    for (const path of [
      "/",
      "/nope",
      "/t/",
      "/t/a",
      "/t/a/b",
      "/perfetto/nope.txt",
      "/perfetto/trace_processor",
    ]) {
      const res = await call(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("Content-Security-Policy"), path).toBe(DEFAULT_CSP);
      expectDefaults(res);
    }
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await call("/embed", method === "DELETE" ? { method } : { method, body: "x" });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET, HEAD");
      expect(res.headers.get("Content-Security-Policy")).toBe(DEFAULT_CSP);
      expectDefaults(res);
    }
  });

  it("applies defaults to thrown errors (500)", async () => {
    const broken = {
      ...makeEnv(),
      ASSETS: { fetch: () => Promise.reject(new Error("boom")) } as unknown as Fetcher,
    };
    const res = await worker.fetch(new Request("https://viewer.example.test/embed.js"), broken);
    expect(res.status).toBe(500);
    expect(res.headers.get("Content-Security-Policy")).toBe(DEFAULT_CSP);
    expectDefaults(res);
    expect(await res.text()).not.toContain("boom");
  });
});

describe("perfetto assets", () => {
  const PERFETTO_CSP = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self' blob: data:",
    "form-action 'self'",
    "object-src 'none'",
    `frame-ancestors ${APP} 'self'`,
  ].join("; ");

  it("serves versioned assets immutable with the Perfetto CSP (no loopback) and strips Set-Cookie", async () => {
    for (const path of [`/perfetto/${VERSION}/frontend_bundle.js`, `/perfetto/${VERSION}/assets/cookie.js`]) {
      const res = await call(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("Content-Security-Policy")).toBe(PERFETTO_CSP);
      expect(res.headers.get("Content-Security-Policy")).not.toMatch(/127\.0\.0\.1|localhost/);
      expectDefaults(res);
    }
  });

  it("serves the index and service worker with short cache + Perfetto CSP", async () => {
    for (const path of ["/perfetto/", "/perfetto/index.html", "/perfetto/service_worker.js"]) {
      const res = await call(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe(
        "public, max-age=300, stale-while-revalidate=86400, no-transform",
      );
      expect(res.headers.get("Content-Security-Policy")).toBe(PERFETTO_CSP);
      expectDefaults(res);
    }
  });

  it("serves LICENSE/NOTICE with the default CSP and hides other root files", async () => {
    for (const path of ["/perfetto/LICENSE", "/perfetto/NOTICE.txt"]) {
      const res = await call(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Security-Policy")).toBe(DEFAULT_CSP);
    }
    expect((await call("/perfetto/trace_processor")).status).toBe(404);
  });

  it("404s catapult_trace_viewer even if the asset exists", async () => {
    for (const ext of ["html", "js"]) {
      const res = await call(`/perfetto/${VERSION}/assets/catapult_trace_viewer.${ext}`);
      expect(res.status).toBe(404);
      expect(res.headers.get("Content-Security-Policy")).toBe(DEFAULT_CSP);
    }
  });

  it("rejects malformed version directories", async () => {
    expect((await call("/perfetto/v59.1-XYZ/x.js")).status).toBe(404);
    expect((await call("/perfetto/other/x.js")).status).toBe(404);
  });
});

describe("embed", () => {
  const EMBED_CSP = `default-src 'self'; script-src 'self'; style-src 'self'; frame-src 'self'; frame-ancestors ${APP}; object-src 'none'`;

  it("serves /embed and /embed.js with the embed CSP", async () => {
    for (const path of ["/embed", "/embed.js", "/embed.css"]) {
      const res = await call(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("Content-Security-Policy")).toBe(EMBED_CSP);
      expect(res.headers.get("Cache-Control")).toBe(
        "public, max-age=300, stale-while-revalidate=86400, no-transform",
      );
      expectDefaults(res);
    }
  });

  it("injects APP_ORIGIN into the vt-app-origin meta", async () => {
    const html = await (await call("/embed")).text();
    expect(html).toContain(`name="vt-app-origin" content="${APP}"`);
  });
});

describe("conditional requests", () => {
  // Browsers merge a 304's headers into the cached response, so a default CSP here would block framing on revisit.
  it("gives a 304 the same CSP and Cache-Control as the 200", async () => {
    for (const path of ["/perfetto/", "/embed"]) {
      const full = await call(path);
      const revalidated = await call(path, { headers: { "If-None-Match": ETAG } });
      expect(full.status, path).toBe(200);
      expect(revalidated.status, path).toBe(304);
      for (const name of ["Content-Security-Policy", "Cache-Control"]) {
        expect(revalidated.headers.get(name), `${path} ${name}`).toBe(full.headers.get(name));
      }
      expect(revalidated.headers.get("Content-Security-Policy")).not.toBe(DEFAULT_CSP);
      expectDefaults(revalidated);
    }
  });
});

describe("GET /t/:ticket/trace.json.gz", () => {
  it("uses a neutral filename in the Perfetto URL", async () => {
    const signedTicket = await ticket("view");
    const url = buildViewUrl("https://viewer.example.test", signedTicket);
    const target = new URLSearchParams(new URL(url).hash.split("?")[1]).get("url") ?? "";
    expect(target).toBe(`/t/${encodeURIComponent(signedTicket)}/trace.json.gz`);
  });

  it("streams a valid ticket at the neutral filename path and rejects the old path", async () => {
    const signedTicket = encodeURIComponent(await ticket("view"));
    const res = await call(`/t/${signedTicket}/trace.json.gz`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(GZ);
    expect((await call(`/t/${signedTicket}`)).status).toBe(404);
  });

  it("streams the gzip object with no-store and no Content-Encoding", async () => {
    const res = await call(`/t/${encodeURIComponent(await ticket("view"))}/trace.json.gz`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/gzip");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Content-Security-Policy")).toBe(DEFAULT_CSP);
    expect(res.headers.has("Content-Encoding")).toBe(false);
    expect(res.headers.has("Content-Disposition")).toBe(false);
    expectDefaults(res);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(GZ);
  });

  it("tracks trace_viewed with bytes + trace id and no actor", async () => {
    vi.mocked(analytics.writeDataPoint).mockClear();
    await (await call(`/t/${encodeURIComponent(await ticket("view"))}/trace.json.gz`)).arrayBuffer();
    expect(analytics.writeDataPoint).toHaveBeenCalledWith({
      blobs: ["trace_viewed", "", TID, "", ""],
      doubles: [GZ.byteLength, 0],
      indexes: ["trace_viewed"],
    });
  });

  it("HEAD works without tracking", async () => {
    vi.mocked(analytics.writeDataPoint).mockClear();
    const res = await call(`/t/${encodeURIComponent(await ticket("view"))}/trace.json.gz`, {
      method: "HEAD",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe(String(GZ.byteLength));
    expect(analytics.writeDataPoint).not.toHaveBeenCalled();
  });

  it("403s for garbage, expired, tampered and wrong-act tickets (with default headers)", async () => {
    const good = await ticket("view");
    const cases = [
      "garbage",
      await ticket("view", undefined, -10),
      `${good.slice(0, -2)}AA`,
      await ticket("download"),
      "%E0%A4%A",
    ];
    for (const t of cases) {
      const res = await call(`/t/${t.startsWith("%") ? t : encodeURIComponent(t)}/trace.json.gz`);
      expect(res.status, t).toBe(403);
      expect(res.headers.get("Content-Security-Policy")).toBe(DEFAULT_CSP);
      expectDefaults(res);
    }
  });

  it("404s when the object is missing", async () => {
    const t = await createTicketService(KEYS).sign({
      tid: "tr_MISSING0123456",
      key: "traces/tr_MISSING0123456.json.gz",
      act: "view",
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const res = await call(`/t/${encodeURIComponent(t)}/trace.json.gz`);
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Security-Policy")).toBe(DEFAULT_CSP);
  });
});

describe("GET /dl/:ticket", () => {
  it("sends an attachment with the sandbox CSP and tracks trace_downloaded", async () => {
    vi.mocked(analytics.writeDataPoint).mockClear();
    const res = await call(`/dl/${encodeURIComponent(await ticket("download", "my-run_1.json"))}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/gzip");
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="my-run_1.json.gz"');
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.has("Content-Encoding")).toBe(false);
    expectDefaults(res);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(GZ);
    expect(analytics.writeDataPoint).toHaveBeenCalledWith(
      expect.objectContaining({
        indexes: ["trace_downloaded"],
        blobs: ["trace_downloaded", "", TID, "", ""],
      }),
    );
  });

  it("defaults the filename to trace", async () => {
    const res = await call(`/dl/${encodeURIComponent(await ticket("download"))}`);
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="trace.json.gz"');
  });

  it("re-sanitizes unexpected filenames (defence in depth)", async () => {
    const { safeFilename } = await import("../src/headers");
    expect(safeFilename('a"b\r\nc/../d.json.gz')).toBe("a_b__c_.._d");
    expect(safeFilename("...")).toBe("trace");
    expect(safeFilename("")).toBe("trace");
    expect(safeFilename("x".repeat(200)).length).toBe(80);
  });

  it("rejects view tickets and bad tickets with 403", async () => {
    for (const t of [await ticket("view"), "garbage"]) {
      const res = await call(`/dl/${encodeURIComponent(t)}`);
      expect(res.status).toBe(403);
      expect(res.headers.get("Content-Security-Policy")).toBe(DEFAULT_CSP);
      expect(res.headers.has("Content-Disposition")).toBe(false);
    }
  });
});

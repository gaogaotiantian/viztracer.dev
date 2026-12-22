// PLAN §17.1 E2E rows 4 (cookie isolation) and 5 (CSP & download hardening) against the viewer Worker.
import { gunzipSync } from "node:zlib";
import {
  fetchDirect,
  mintTicketUrls,
  registeredUpload,
  sessionCookieForApp,
  ticketPath,
} from "./support/api";
import { e2eTrace } from "./support/fixture";
import { VIEWER_DIRECT, VIEWER_ORIGIN } from "./support/stack";
import { expect, test } from "./support/test";

const TRACE = e2eTrace();
const PERFETTO_CSP = /default-src 'self'.*frame-ancestors/;
const CATAPULT_ASSET = "/perfetto/v59.1-4f100e932/assets/catapult_trace_viewer.html";

test.describe("viewer hardening", () => {
  let urls = { viewUrl: "", downloadUrl: "" };
  let traceId = "";
  test.beforeAll(async () => {
    traceId = await registeredUpload("Hardening trace", TRACE);
    urls = await mintTicketUrls(traceId);
  });

  test("every viewer response seen in a browser session carries a CSP header", async ({ page, watch }) => {
    await page.goto(urls.viewUrl);
    await expect.poll(() => watch.viewerResponses.length, { timeout: 60_000 }).toBeGreaterThan(0);
    for (const response of watch.viewerResponses) {
      expect(response.csp, response.url).toBeTruthy();
    }
    // The /perfetto/ entry carries the Perfetto-specific CSP (frame-ancestors = the app origin only).
    const index = watch.viewerResponses.find((r) => r.url === `${VIEWER_ORIGIN}/perfetto/`);
    expect(index?.csp ?? "").toMatch(PERFETTO_CSP);
  });

  test("unknown paths and removed Perfetto assets are 404 with the default CSP", async () => {
    for (const path of ["/does-not-exist", CATAPULT_ASSET]) {
      const res = await fetch(`${VIEWER_DIRECT}${path}`);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("content-security-policy"), path).toContain("default-src 'none'");
      expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
    }
  });

  test("the stored trace stream is gzip under the no-store default CSP", async () => {
    const res = await fetch(`${VIEWER_DIRECT}${ticketPath(urls.viewUrl)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8")).toContain(
      "viztracer_file_info",
    );
  });

  test("@m4 /dl/:ticket is an attachment with nosniff and a sandboxed download CSP", async () => {
    const res = await fetchDirect(urls.downloadUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename=".+\.json\.gz"$/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  test("the viewer origin never receives the registered session cookie", async ({ context, page, watch }) => {
    await context.addCookies([sessionCookieForApp()]);
    // The owner's hosted view: the app page is authenticated by the cookie, the viewer iframe must not see it.
    await page.goto(`/t/${traceId}`);
    await expect(page.getByTestId("trace-title")).toHaveText("Hardening trace");
    await expect.poll(() => watch.viewerResponses.length, { timeout: 60_000 }).toBeGreaterThan(0);
    expect(watch.appRequests.length).toBeGreaterThan(0);
    expect(watch.viewerCookieLeaks).toEqual([]);
    expect((await context.cookies(VIEWER_ORIGIN)).map((c) => c.name)).toEqual([]);
  });
});

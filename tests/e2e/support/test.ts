// Playwright `test` extended with a browser-wide network watcher. Every request is observed at the BrowserContext
// level, so iframes, nested frames, and workers are covered, not just the top page.
import { type BrowserContext, test as base, expect, type Request } from "@playwright/test";
import { APP_ORIGIN, SESSION_COOKIE_NAME, VIEWER_ORIGIN } from "./stack";

export interface ViewerResponse {
  url: string;
  status: number;
  csp: string | undefined;
}

export interface NetworkWatch {
  /** URLs of requests that left the app and viewer origins. Requests blocked by CSP never left, so they are excluded. */
  externalUrls(): string[];
  /** Marker for {@link externalSince}. */
  mark(): number;
  externalSince(mark: number): string[];
  /** Every request to the app origin (method + URL). */
  appRequests: { method: string; url: string }[];
  /** Every response served by the viewer origin. */
  viewerResponses: ViewerResponse[];
  /** Viewer-origin requests whose `Cookie` header carried the registered session cookie. */
  viewerCookieLeaks: string[];
}

const NON_NETWORK_SCHEMES = new Set(["data:", "blob:", "about:"]);

function isCspBlocked(req: Request): boolean {
  const reason = req.failure()?.errorText ?? "";
  return reason.includes("BLOCKED_BY_CSP") || reason.includes("CSP");
}

function attach(context: BrowserContext): NetworkWatch {
  const outbound: Request[] = [];
  const appRequests: { method: string; url: string }[] = [];
  const viewerCookieLeaks: string[] = [];
  const viewerResponses: ViewerResponse[] = [];

  context.on("request", (req) => {
    const url = new URL(req.url());
    if (NON_NETWORK_SCHEMES.has(url.protocol)) return;
    if (url.origin === APP_ORIGIN) {
      appRequests.push({ method: req.method(), url: req.url() });
    } else if (url.origin === VIEWER_ORIGIN) {
      if ((req.headers().cookie ?? "").includes(`${SESSION_COOKIE_NAME}=`)) viewerCookieLeaks.push(req.url());
    } else {
      outbound.push(req);
    }
  });
  context.on("response", (res) => {
    const url = new URL(res.url());
    if (url.origin === VIEWER_ORIGIN) {
      viewerResponses.push({
        url: res.url(),
        status: res.status(),
        csp: res.headers()["content-security-policy"],
      });
    }
  });

  const externalFrom = (start: number): string[] =>
    outbound
      .slice(start)
      .filter((req) => !isCspBlocked(req))
      .map((req) => req.url());
  return {
    externalUrls: () => externalFrom(0),
    mark: () => outbound.length,
    externalSince: (mark) => externalFrom(mark),
    appRequests,
    viewerResponses,
    viewerCookieLeaks,
  };
}

export const test = base.extend<{ watch: NetworkWatch }>({
  watch: [
    async ({ context }, use) => {
      await use(attach(context));
    },
    { auto: true },
  ],
});

export { expect };

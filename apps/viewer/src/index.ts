import type { ViewerEnv } from "@vt/contracts/env";
import { createAnalyticsSink, createLogger } from "@vt/observability";
import { createTicketService } from "@vt/storage";
import {
  DOWNLOAD_CSP,
  embedCsp,
  finalize,
  IMMUTABLE,
  NO_STORE,
  perfettoCsp,
  plain,
  type RouteHeaders,
  SHORT_CACHE,
  safeFilename,
} from "./headers";

// Cookie-less viewer Worker (PLAN §14.3). Only GET/HEAD; every response goes through `finalize`.
//
// Ticket failures: malformed / bad-MAC / expired / wrong-act tickets -> 403 (no distinction); valid ticket whose
// R2 object is gone -> 404.

const VERSION_DIR = /^\/perfetto\/v\d+\.\d+-[0-9a-f]+\/.+$/;
const CATAPULT = /catapult_trace_viewer\.(html|js)$/;
const PERFETTO_ROOT_PERFETTO_CSP = new Set([
  "/perfetto/",
  "/perfetto/index.html",
  "/perfetto/service_worker.js",
]);
const PERFETTO_ROOT_PLAIN = new Set(["/perfetto/LICENSE", "/perfetto/NOTICE.txt"]);

const ticketServices = new Map<string, ReturnType<typeof createTicketService>>();

function ticketsFor(keys: string): ReturnType<typeof createTicketService> {
  let service = ticketServices.get(keys);
  if (!service) {
    service = createTicketService(keys);
    ticketServices.set(keys, service);
  }
  return service;
}

function sinkFor(env: ViewerEnv) {
  return createAnalyticsSink({
    dataset: env.ANALYTICS,
    logger: createLogger({ base: { service: "viewer" } }),
  });
}

type Handled = { response: Response; route: RouteHeaders };

const notFound = (): Handled => ({ response: plain(404, "Not found"), route: {} });

/**
 * Fetch a static asset. A 304 gets the same route headers as the 200, because browsers merge a 304's headers into
 * the cached response (RFC 9111 §4.3.4). Other statuses (404, redirects) keep the default CSP so nothing leaks a
 * wider policy.
 */
async function asset(request: Request, env: ViewerEnv, route: RouteHeaders): Promise<Handled> {
  const response = await env.ASSETS.fetch(request);
  const ok = response.status === 200 || response.status === 304;
  return { response, route: ok ? route : {} };
}

async function embedPage(request: Request, env: ViewerEnv): Promise<Handled> {
  const handled = await asset(request, env, { csp: embedCsp(env.APP_ORIGIN), cacheControl: SHORT_CACHE });
  // A 304 has no body (the browser's cached copy is already rewritten); it keeps the route headers from `asset`.
  if (handled.response.status !== 200) return handled;
  // embed.js has no inline config: the app origin travels in a <meta> that the Worker fills in.
  const rewritten = new HTMLRewriter()
    .on('meta[name="vt-app-origin"]', {
      element(el) {
        el.setAttribute("content", env.APP_ORIGIN);
      },
    })
    .transform(handled.response);
  return { response: rewritten, route: handled.route };
}

async function ticketRoute(
  request: Request,
  env: ViewerEnv,
  rawTicket: string,
  act: "view" | "download",
): Promise<Handled> {
  let ticket: string;
  try {
    ticket = decodeURIComponent(rawTicket);
  } catch {
    return { response: plain(403, "Forbidden"), route: {} };
  }
  const payload = await ticketsFor(env.TICKET_HMAC_KEYS).verify(ticket, act);
  if (!payload) return { response: plain(403, "Forbidden"), route: {} };

  const head = request.method === "HEAD";
  const object = head ? await env.TRACE_BUCKET.head(payload.key) : await env.TRACE_BUCKET.get(payload.key);
  if (!object) return notFound();
  const trace: R2Object = object;
  const stream: ReadableStream | null = "body" in object ? (object.body as ReadableStream) : null;

  const headers = new Headers({
    "Content-Type": "application/gzip",
    "Content-Length": String(trace.size),
  });
  if (act === "download") {
    headers.set("Content-Disposition", `attachment; filename="${safeFilename(payload.fn)}.json.gz"`);
  }
  if (!head) {
    sinkFor(env).track({
      type: act === "view" ? "trace_viewed" : "trace_downloaded",
      traceId: payload.tid,
      bytes: trace.size,
    });
  }
  return {
    response: new Response(head ? null : stream, { status: 200, headers }),
    route: act === "view" ? { cacheControl: NO_STORE } : { csp: DOWNLOAD_CSP, cacheControl: NO_STORE },
  };
}

async function handle(request: Request, env: ViewerEnv): Promise<Handled> {
  const { pathname } = new URL(request.url);

  if (pathname === "/embed") return embedPage(request, env);
  if (pathname === "/embed.js" || pathname === "/embed.css") {
    return asset(request, env, { csp: embedCsp(env.APP_ORIGIN), cacheControl: SHORT_CACHE });
  }

  if (pathname.startsWith("/perfetto/")) {
    if (CATAPULT.test(pathname)) return notFound();
    const perfetto = perfettoCsp(env.APP_ORIGIN);
    if (VERSION_DIR.test(pathname)) return asset(request, env, { csp: perfetto, cacheControl: IMMUTABLE });
    if (PERFETTO_ROOT_PERFETTO_CSP.has(pathname)) {
      return asset(request, env, { csp: perfetto, cacheControl: SHORT_CACHE });
    }
    if (PERFETTO_ROOT_PLAIN.has(pathname)) return asset(request, env, { cacheControl: SHORT_CACHE });
    return notFound();
  }

  const view = /^\/t\/([^/]+)\/trace\.json\.gz$/.exec(pathname);
  if (view?.[1]) return ticketRoute(request, env, view[1], "view");
  const download = /^\/dl\/([^/]+)$/.exec(pathname);
  if (download?.[1]) return ticketRoute(request, env, download[1], "download");

  return notFound();
}

export default {
  async fetch(request: Request, env: ViewerEnv): Promise<Response> {
    try {
      if (request.method !== "GET" && request.method !== "HEAD") {
        const res = plain(405, "Method not allowed");
        res.headers.set("Allow", "GET, HEAD");
        return finalize(res);
      }
      const { response, route } = await handle(request, env);
      return finalize(response, route);
    } catch {
      return finalize(plain(500, "Internal Server Error"));
    }
  },
};

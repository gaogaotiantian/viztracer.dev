// Viewer header policy (PLAN §14.3). Every response leaves the Worker through `finalize`, so 403/404/405/500 and
// thrown errors all carry the same defaults; allowlisted routes only narrow/override the CSP and Cache-Control.

export const DEFAULT_CSP = "default-src 'none'; frame-ancestors 'none'";
export const DOWNLOAD_CSP = "default-src 'none'; sandbox";
export const NO_STORE = "private, no-store";
export const IMMUTABLE = "public, max-age=31536000, immutable";
export const SHORT_CACHE = "public, max-age=300, stale-while-revalidate=86400, no-transform";

const BASE_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["X-Robots-Tag", "noindex"],
  ["Referrer-Policy", "no-referrer"],
  ["Strict-Transport-Security", "max-age=31536000; includeSubDomains"],
];

/** Loopback is intentionally excluded from connect-src so Perfetto's 127.0.0.1:9001 probe never leaves the page. */
export function perfettoCsp(appOrigin: string): string {
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self' blob: data:",
    "form-action 'self'",
    "object-src 'none'",
    `frame-ancestors ${appOrigin} 'self'`,
  ].join("; ");
}

export function embedCsp(appOrigin: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "frame-src 'self'",
    `frame-ancestors ${appOrigin}`,
    "object-src 'none'",
  ].join("; ");
}

export interface RouteHeaders {
  csp?: string;
  cacheControl?: string;
}

/** Applies default + route headers. Never emits (and strips upstream) Set-Cookie. */
export function finalize(response: Response, route: RouteHeaders = {}): Response {
  const out = new Response(response.body, response);
  for (const [name, value] of BASE_HEADERS) out.headers.set(name, value);
  out.headers.set(
    "Content-Security-Policy",
    route.csp ?? out.headers.get("Content-Security-Policy") ?? DEFAULT_CSP,
  );
  if (route.cacheControl) out.headers.set("Cache-Control", route.cacheControl);
  out.headers.delete("Set-Cookie");
  return out;
}

export function plain(status: number, body: string): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

/** Strips extension-ish suffixes and anything outside [A-Za-z0-9._-]; falls back to `trace`. */
export function safeFilename(fn: string | undefined): string {
  const cleaned = (fn ?? "")
    .replace(/\.(json\.gz|json|gz)$/i, "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : "trace";
}

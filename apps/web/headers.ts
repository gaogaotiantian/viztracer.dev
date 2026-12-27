// Build-time generation of `dist/_headers` (PLAN §14.1, §16). Static Asset hits on the app origin get exactly the
// same security headers as Worker responses (`apps/api/src/middleware/security.ts`), parameterised per environment
// by VITE_VIEWER_ORIGIN so local/staging/production never share a hardcoded domain.

export const DEFAULT_VIEWER_ORIGIN = "http://localhost:8788";
export const DEFAULT_APP_ORIGIN = "http://localhost:8787";

/** Throws unless `value` is a bare http(s) origin (no path, query or trailing slash). */
export function assertOrigin(value: string, name = "VITE_VIEWER_ORIGIN"): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL: ${JSON.stringify(value)}`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== value) {
    throw new Error(`${name} must be a bare http(s) origin like https://example.com, got ${value}`);
  }
  return value;
}

/** Build-time origins: required for `vite build`, localhost defaults only for the dev server. */
export function resolveOrigins(env: Record<string, string>, command: "build" | "serve") {
  if (command === "build") {
    const missing = ["VITE_APP_ORIGIN", "VITE_VIEWER_ORIGIN"].filter((name) => !env[name]);
    if (missing.length > 0) {
      throw new Error(
        `${missing.join(", ")} required for builds (e.g. VITE_APP_ORIGIN=https://app.example.com VITE_VIEWER_ORIGIN=https://viewer.example.com)`,
      );
    }
  }
  return {
    appOrigin: assertOrigin(env.VITE_APP_ORIGIN || DEFAULT_APP_ORIGIN, "VITE_APP_ORIGIN"),
    viewerOrigin: assertOrigin(env.VITE_VIEWER_ORIGIN || DEFAULT_VIEWER_ORIGIN, "VITE_VIEWER_ORIGIN"),
  };
}

/** Must stay byte-identical to `appCsp()` in apps/api/src/middleware/security.ts (asserted by a test). */
export function appCsp(viewerOrigin: string): string {
  return [
    "default-src 'self'",
    "script-src 'self' https://challenges.cloudflare.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    `frame-src ${viewerOrigin} https://challenges.cloudflare.com`,
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ");
}

export function buildHeadersFile(viewerOrigin: string, staging = false): string {
  const origin = assertOrigin(viewerOrigin);
  const lines = [
    "/*",
    "  Cache-Control: no-transform",
    ...(staging ? ["  X-Robots-Tag: noindex"] : []),
    "  Strict-Transport-Security: max-age=31536000; includeSubDomains",
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: no-referrer",
    `  Content-Security-Policy: ${appCsp(origin)}`,
    "/assets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/index.html",
    "  Cache-Control: no-cache",
    "/",
    "  Cache-Control: no-cache",
    "",
  ];
  return lines.join("\n");
}

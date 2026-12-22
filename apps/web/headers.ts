// Build-time generation of `dist/_headers` (PLAN §14.1, §16). Static Asset hits on the app origin get exactly the
// same security headers as Worker responses (`apps/api/src/middleware/security.ts`), parameterised per environment
// by VITE_VIEWER_ORIGIN so local/staging/production never share a hardcoded domain.

export const DEFAULT_VIEWER_ORIGIN = "http://localhost:8788";

/** Throws unless `value` is a bare http(s) origin (no path, query or trailing slash). */
export function assertOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`VITE_VIEWER_ORIGIN is not a valid URL: ${JSON.stringify(value)}`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== value) {
    throw new Error(
      `VITE_VIEWER_ORIGIN must be a bare http(s) origin like https://viewer.example.com, got ${value}`,
    );
  }
  return value;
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

export function buildHeadersFile(viewerOrigin: string): string {
  const origin = assertOrigin(viewerOrigin);
  const lines = [
    "/*",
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

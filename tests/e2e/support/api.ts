// Node-side calls to the running stack (no browser, so no watcher involvement). The session cookie comes from
// global setup; uploads and tickets use the same contracts the SPA uses.
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { APP_DIRECT, APP_ORIGIN, direct, VIEWER_DIRECT } from "./stack";

/** `name=value` of the seeded `__Host-vt_session` cookie (set by global setup). */
export function registeredCookie(): string {
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: handed from global setup to workers, not a build input
  const cookie = process.env.VT_E2E_SESSION_COOKIE;
  if (!cookie) throw new Error("VT_E2E_SESSION_COOKIE is not set (global setup did not run?)");
  return cookie;
}

export function registeredCookieParts(): { name: string; value: string } {
  const cookie = registeredCookie();
  const at = cookie.indexOf("=");
  return { name: cookie.slice(0, at), value: cookie.slice(at + 1) };
}

/** Single-PUT registered upload (private, no Turnstile). Returns the trace id. */
export async function registeredUpload(title: string, plain: Buffer): Promise<string> {
  const gz = gzipSync(plain);
  const res = await fetch(`${APP_DIRECT}/api/v1/uploads`, {
    method: "PUT",
    headers: {
      Origin: APP_ORIGIN,
      Cookie: registeredCookie(),
      "Content-Type": "application/gzip",
      "X-Trace-Meta": Buffer.from(JSON.stringify({ title, hasSourceCode: true, isScrubbed: false })).toString(
        "base64url",
      ),
      "X-Trace-Sha256": createHash("sha256").update(gz).digest("hex"),
    },
    body: gz,
  });
  if (res.status !== 201) throw new Error(`registered upload failed: HTTP ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { trace: { id: string } };
  return body.trace.id;
}

/** Node-side fetch of an app/viewer URL via the direct loopback address. */
export function fetchDirect(url: string, init?: RequestInit): Promise<Response> {
  return fetch(direct(url), init);
}

/**
 * Cookie attributes for the seeded session on the app host only (host-only `__Host-` cookie). CDP rejects Secure
 * cookies set for an `http:` URL, so the cookie is registered for the https form of the same host; Chromium still
 * sends Secure cookies to `http://*.localhost` (a secure context), and only to that host — never to viewer.localhost.
 */
export function sessionCookieForApp(): {
  name: string;
  value: string;
  url: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Lax";
} {
  return {
    ...registeredCookieParts(),
    url: `${APP_ORIGIN.replace("http:", "https:")}/`,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  };
}

/** Owner-minted view + download URLs for a registered trace. */
export async function mintTicketUrls(traceId: string): Promise<{ viewUrl: string; downloadUrl: string }> {
  const res = await fetch(`${APP_DIRECT}/api/v1/traces/${traceId}/ticket`, {
    method: "POST",
    headers: { Origin: APP_ORIGIN, Cookie: registeredCookie() },
  });
  if (res.status !== 200) throw new Error(`ticket mint failed: HTTP ${res.status}`);
  return (await res.json()) as { viewUrl: string; downloadUrl: string };
}

/** Resolves an anonymous share URL (`/s/<token>`) to the viewer URL the SPA would embed. */
export async function shareViewUrl(shareUrl: string): Promise<string> {
  const token = new URL(shareUrl).pathname.split("/").at(-1) ?? "";
  const res = await fetch(`${APP_DIRECT}/api/v1/share/${token}`);
  if (res.status !== 200) throw new Error(`share lookup failed: HTTP ${res.status}`);
  return ((await res.json()) as { viewUrl: string }).viewUrl;
}

/** Viewer trace path inside the Perfetto URL, including the neutral filename. */
export function ticketPath(viewUrl: string): string {
  const target = new URLSearchParams(new URL(viewUrl).hash.split("?")[1] ?? "").get("url") ?? "";
  if (!/^\/t\/[^/]+\/trace\.json\.gz$/.test(target)) throw new Error("invalid viewer trace path");
  return target;
}

/** Downloads and gunzips the stored trace behind a viewer `/t/` ticket (what the viewer streams). */
export async function fetchStoredTrace(viewUrl: string): Promise<unknown> {
  const res = await fetch(`${VIEWER_DIRECT}${ticketPath(viewUrl)}`);
  if (res.status !== 200) throw new Error(`viewer /t/ failed: HTTP ${res.status}`);
  return JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8")) as unknown;
}

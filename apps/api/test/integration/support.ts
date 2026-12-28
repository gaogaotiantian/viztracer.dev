// Shared helpers for the S2 worker-pool integration tests. Everything goes through the REAL production app from
// `createApp()` (no injected services), so only bindings and outbound network are substituted.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SESSION_COOKIE_NAME } from "@vt/auth";
import { encodeUploadMeta, HEADERS, sha256Hex } from "@vt/contracts";
import type { AppEnv } from "@vt/contracts/env";
import { gzip, smallTraceV2 } from "@vt/test-fixtures";
import { vi } from "vitest";
import { createApp } from "../../src/index";

export const APP_ORIGIN = "https://app.test";
export const VIEWER_ORIGIN = "https://viewer.app.test";
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** Any token is accepted by the stub below; the real verifier still POSTs it (asserted in flow.test.ts). */
export const TURNSTILE_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";

export const app = createApp();

/** Outbound `fetch` stub: Turnstile siteverify returns success and records the posted token; everything else is real. */
export function stubTurnstile(): { posted: string[] } {
  const posted: string[] = [];
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === TURNSTILE_VERIFY_URL) {
      const body = init?.body;
      if (body instanceof URLSearchParams) posted.push(body.get("response") ?? "");
      return Response.json({ success: true });
    }
    return real(input, init);
  });
  return { posted };
}

/** Fake `ASSETS` binding that always serves the given HTML (what `/s/:token` fetches as `/index.html`). */
export function fakeAssets(html: string): Fetcher {
  return {
    fetch: async () => new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }),
  } as unknown as Fetcher;
}

/** Calls the production app. Mutating requests default to `Origin: APP_ORIGIN`; `envOverride` swaps bindings. */
export async function call(
  path: string,
  init: RequestInit = {},
  envOverride: Partial<AppEnv> = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  const method = (init.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD" && !headers.has("Origin")) headers.set("Origin", APP_ORIGIN);
  return callRaw(path, { ...init, headers }, envOverride);
}

/** Like {@link call} but sends exactly the given headers (no automatic `Origin`), as a non-browser client would. */
export async function callRaw(
  path: string,
  init: RequestInit = {},
  envOverride: Partial<AppEnv> = {},
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(new URL(path, APP_ORIGIN), init),
    { ...env, ...envOverride } as AppEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

/** Signed `__Host-vt_session` cookie value for a seeded session, mirroring Better Auth's signing (see auth.test.ts). */
export async function sessionCookie(userId: string): Promise<string> {
  const token = `itok_${userId}_${crypto.randomUUID().replaceAll("-", "")}`;
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, token, expires_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 1, 1)",
  )
    .bind(`sess_${token}`, userId, token, Date.now() + 86_400_000)
    .run();
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.BETTER_AUTH_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)));
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(`${token}.${b64}`)}`;
}

/** Headers for a single-PUT anonymous upload of `bytes` (gzip). */
export async function anonUploadInit(
  bytes: Uint8Array<ArrayBuffer>,
  title = "Integration trace",
): Promise<RequestInit> {
  return {
    method: "PUT",
    headers: {
      "Content-Type": "application/gzip",
      "Content-Length": String(bytes.byteLength),
      [HEADERS.TRACE_META]: encodeUploadMeta({ title, hasSourceCode: true, isScrubbed: true }),
      [HEADERS.TRACE_SHA256]: await sha256Hex(bytes),
      [HEADERS.TURNSTILE_TOKEN]: TURNSTILE_TOKEN,
    },
    body: bytes,
  };
}

export const traceBytes = (): Promise<Uint8Array<ArrayBuffer>> => gzip(smallTraceV2());

import { env } from "cloudflare:workers";
import { encodeUploadMeta, HEADERS, sha256Hex } from "@vt/contracts";
import { gzip, smallTraceV2 } from "@vt/test-fixtures";
import { createUploadRoutes } from "../../src/routes/uploads";
import { makeTestApp, type TestApp, type TestAppOptions } from "../harness";

export function makeUploadApp(opts: TestAppOptions = {}): TestApp {
  return makeTestApp((app) => app.route("/", createUploadRoutes()), opts);
}

export interface UploadOptions {
  sha?: string;
  contentLength?: number;
  turnstile?: string | null;
  headers?: Record<string, string>;
  body?: BodyInit;
}

export async function validTraceBytes(): Promise<Uint8Array<ArrayBuffer>> {
  return gzip(smallTraceV2());
}

export async function putUpload(
  t: TestApp,
  bytes: Uint8Array<ArrayBuffer>,
  o: UploadOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/gzip",
    "Content-Length": String(o.contentLength ?? bytes.byteLength),
    [HEADERS.TRACE_META]: encodeUploadMeta({ title: "My trace", hasSourceCode: false, isScrubbed: false }),
    [HEADERS.TRACE_SHA256]: o.sha ?? (await sha256Hex(bytes)),
    ...o.headers,
  };
  if (o.turnstile !== null && o.turnstile !== undefined) headers[HEADERS.TURNSTILE_TOKEN] = o.turnstile;
  return t.request("/api/v1/uploads", { method: "PUT", headers, body: o.body ?? bytes });
}

export async function resetStorage(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM traces"),
    env.DB.prepare("DELETE FROM daily_upload_counters"),
    env.DB.prepare("DELETE FROM system_config"),
    env.DB.prepare("DELETE FROM blocked_hashes"),
  ]);
  const listed = await env.TRACE_BUCKET.list();
  if (listed.objects.length > 0) await env.TRACE_BUCKET.delete(listed.objects.map((o) => o.key));
}

export async function r2Keys(): Promise<string[]> {
  return (await env.TRACE_BUCKET.list()).objects.map((o) => o.key);
}

export async function traceRows(): Promise<{ id: string; state: string }[]> {
  const res = await env.DB.prepare("SELECT id, state FROM traces ORDER BY id").all<{
    id: string;
    state: string;
  }>();
  return res.results;
}

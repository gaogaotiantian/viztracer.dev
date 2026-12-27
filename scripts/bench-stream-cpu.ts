#!/usr/bin/env node
// Staging benchmark (PLAN §17.1). Self-contained on purpose: runs with plain Node type-stripping, no bundler.
//
//   node --experimental-strip-types scripts/bench-stream-cpu.ts \
//     --app-origin https://staging.example --viewer-origin https://viewer.staging.example \
//     [--size-mib 25] [--session-cookie '__Host-vt_session=…'] [--turnstile-token …]
//
// What it does:
//   1. Checksum encoding check: PUT a small trace with a WRONG X-Trace-Sha256 (expect 400 CHECKSUM_MISMATCH), then
//      the right one (expect 201). Proves R2 accepts the `{ sha256 }` hex encoding on the real bucket.
//   2. Throughput: PUT a deterministic ~N MiB gzip trace (expect 201), mint a view ticket, then GET /t/<ticket>/trace.json.gz from
//      the viewer origin and time the full body. Reports wall time and bytes/s.
//   3. CPU-ms is NOT visible from the client. The script prints the X-Request-Id to find the request in Workers Logs
//      (or `wrangler tail`) and the exact steps to read the `cpuTime` field for the PUT and the GET.
//
// Auth: a registered session cookie (`--session-cookie`) is required above the anonymous 10 MiB cap. Anonymous mode
// (`--turnstile-token`) works only for --size-mib <= 10 and counts against the daily anonymous quota (3/day/IP).

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
// Direct source imports work with Node's type stripping; the contracts barrel has extensionless imports.
import { TIER_LIMITS } from "../packages/contracts/src/limits.ts";
import {
  PublicShareResponseSchema,
  TicketResponseSchema,
  type UploadResponse,
  UploadResponseSchema,
} from "../packages/contracts/src/schemas.ts";

const MIB = 1024 * 1024;
const ANON_MAX_MIB = TIER_LIMITS.anonymous.maxCompressedBytes / MIB;
const FREE_MAX_MIB = TIER_LIMITS.free.maxCompressedBytes / MIB;
const SMALL_TRACE_KIB = 4;

const USAGE = `Usage: node --experimental-strip-types scripts/bench-stream-cpu.ts --app-origin <url> --viewer-origin <url> [options]

Required:
  --app-origin <url>        API/SPA origin, e.g. https://staging.example
  --viewer-origin <url>     Viewer origin, e.g. https://viewer.staging.example

Options:
  --size-mib <n>            Approximate gzip upload size in MiB (default 25; 1..25)
  --session-cookie <value>  Registered session, "__Host-vt_session=<value>" (required above ${ANON_MAX_MIB} MiB)
  --turnstile-token <tok>   Anonymous mode: Turnstile token for PUT /api/v1/uploads (size must be <= ${ANON_MAX_MIB} MiB)
  -h, --help                Show this help

Output is one line per measurement plus a JSON summary on the last line.
CPU-ms: find the request by X-Request-Id in Workers Logs (dashboard, Observability) or run
  pnpm --filter @vt/api exec wrangler tail --env staging --format json
and read the "cpuTime" field (microseconds in Workers Logs) of the PUT /api/v1/uploads and GET /t/:ticket/trace.json.gz events.
`;

interface Options {
  appOrigin: string;
  viewerOrigin: string;
  sizeMib: number;
  sessionCookie: string | null;
  turnstileToken: string | null;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Options | "help" {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") return "help";
    if (!arg.startsWith("--")) throw new UsageError(`unexpected argument: ${arg}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
    values.set(arg.slice(2), value);
    i++;
  }
  const known = new Set(["app-origin", "viewer-origin", "size-mib", "session-cookie", "turnstile-token"]);
  for (const key of values.keys()) if (!known.has(key)) throw new UsageError(`unknown option: --${key}`);

  const appOrigin = values.get("app-origin");
  const viewerOrigin = values.get("viewer-origin");
  if (!appOrigin || !viewerOrigin) throw new UsageError("--app-origin and --viewer-origin are required");
  for (const origin of [appOrigin, viewerOrigin]) {
    const url = new URL(origin);
    if (url.pathname !== "/" || url.search || url.hash)
      throw new UsageError(`origin must not include a path: ${origin}`);
  }
  const sizeMib = Number(values.get("size-mib") ?? "25");
  if (!Number.isInteger(sizeMib) || sizeMib < 1 || sizeMib > FREE_MAX_MIB) {
    throw new UsageError(`--size-mib must be an integer between 1 and ${FREE_MAX_MIB}`);
  }
  const sessionCookie = values.get("session-cookie") ?? null;
  const turnstileToken = values.get("turnstile-token") ?? null;
  if (!sessionCookie && !turnstileToken)
    throw new UsageError("pass --session-cookie (registered) or --turnstile-token");
  if (!sessionCookie && sizeMib > ANON_MAX_MIB) {
    throw new UsageError(
      `anonymous uploads are capped at ${ANON_MAX_MIB} MiB; use --session-cookie for ${sizeMib} MiB`,
    );
  }
  return {
    appOrigin: appOrigin.replace(/\/+$/, ""),
    viewerOrigin: viewerOrigin.replace(/\/+$/, ""),
    sizeMib,
    sessionCookie,
    turnstileToken,
  };
}

/** Deterministic pseudo-random bytes: SHA-256 in counter mode (same output on every run and machine). */
function deterministicBytes(length: number, seed: string): Buffer {
  const out = Buffer.alloc(length);
  const base = createHash("sha256").update(seed);
  for (let block = 0, offset = 0; offset < length; block++, offset += 32) {
    const digest = base.copy().update(String(block)).digest();
    digest.copy(out, offset, 0, Math.min(32, length - offset));
  }
  return out;
}

/**
 * A VizTracer-shaped trace whose gzip size is close to `sizeMib`. Base64 of random bytes is ~6 bits/char, so gzip
 * output ≈ the raw random length. The actual compressed size is reported.
 */
function makeTrace(sizeMib: number): Buffer {
  const blob = deterministicBytes(Math.floor(sizeMib * MIB * 0.99), `vt-bench-${sizeMib}`).toString("base64");
  const body = {
    traceEvents: [
      { ph: "M", pid: 1, tid: 1, name: "process_name", args: { name: "bench" } },
      { ph: "X", pid: 1, tid: 1, ts: 1000, dur: 500, name: "bench (bench.py:1)", cat: "FEE", args: { blob } },
    ],
    metadata: {
      viztracer_version: "2.0.0",
      viztracer_overflow: false,
      viztracer_base_time_ns: 1734567890123,
    },
  };
  return Buffer.from(JSON.stringify(body));
}

function smallTrace(): Buffer {
  const blob = deterministicBytes(SMALL_TRACE_KIB * 1024, "vt-bench-small").toString("base64");
  return Buffer.from(
    JSON.stringify({
      traceEvents: [{ ph: "X", pid: 1, tid: 1, ts: 1, dur: 1, name: "small (small.py:1)", args: { blob } }],
      metadata: {
        viztracer_version: "2.0.0",
        viztracer_overflow: false,
        viztracer_base_time_ns: 1734567890123,
      },
    }),
  );
}

function uploadHeaders(opts: Options, sha256: string, title: string): Record<string, string> {
  const meta = { title, hasSourceCode: false, isScrubbed: false };
  const headers: Record<string, string> = {
    Origin: opts.appOrigin,
    "Content-Type": "application/gzip",
    "X-Trace-Meta": Buffer.from(JSON.stringify(meta)).toString("base64url"),
    "X-Trace-Sha256": sha256,
  };
  if (opts.sessionCookie) headers.Cookie = opts.sessionCookie;
  if (opts.turnstileToken) headers["X-Turnstile-Token"] = opts.turnstileToken;
  return headers;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function errorCode(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === "string" ? parsed.error.code : text.slice(0, 120);
  } catch {
    return text.slice(0, 120);
  }
}

async function put(opts: Options, gz: Buffer, sha: string, title: string): Promise<Response> {
  return fetch(`${opts.appOrigin}/api/v1/uploads`, {
    method: "PUT",
    headers: uploadHeaders(opts, sha, title),
    body: gz,
  });
}

async function checksumCheck(opts: Options): Promise<{ wrongRejected: boolean; rightAccepted: boolean }> {
  const gz = gzipSync(smallTrace());
  const wrong = await put(opts, gz, "0".repeat(64), "bench checksum (wrong)");
  const wrongCode = wrong.status === 400 ? await errorCode(wrong) : `HTTP ${wrong.status}`;
  const wrongRejected = wrong.status === 400 && wrongCode === "CHECKSUM_MISMATCH";
  console.log(
    `checksum wrong sha256 -> ${wrong.status} ${wrongCode} (${wrongRejected ? "OK" : "UNEXPECTED"}) X-Request-Id=${wrong.headers.get("X-Request-Id") ?? "-"}`,
  );

  const right = await put(opts, gz, sha256Hex(gz), "bench checksum (right)");
  const rightAccepted = right.status === 201;
  const rightBody = rightAccepted ? null : await errorCode(right);
  console.log(
    `checksum right sha256 -> ${right.status}${rightBody ? ` ${rightBody}` : ""} (${rightAccepted ? "OK" : "UNEXPECTED"}) X-Request-Id=${right.headers.get("X-Request-Id") ?? "-"}`,
  );
  return { wrongRejected, rightAccepted };
}

/** Registered: owner ticket endpoint. Anonymous: resolve the share token from the upload response. */
async function mintViewUrl(opts: Options, upload: UploadResponse): Promise<string> {
  if (opts.sessionCookie) {
    const res = await fetch(`${opts.appOrigin}/api/v1/traces/${upload.trace.id}/ticket`, {
      method: "POST",
      headers: { Origin: opts.appOrigin, Cookie: opts.sessionCookie },
    });
    if (res.status !== 200) throw new Error(`ticket mint failed: HTTP ${res.status} ${await errorCode(res)}`);
    return TicketResponseSchema.parse(await res.json()).viewUrl;
  }
  const token = new URL(upload.shareUrl ?? "").pathname.split("/").at(-1) ?? "";
  const res = await fetch(`${opts.appOrigin}/api/v1/share/${token}`);
  if (res.status !== 200) throw new Error(`share lookup failed: HTTP ${res.status}`);
  return PublicShareResponseSchema.parse(await res.json()).viewUrl;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === "help") {
    console.log(USAGE);
    return;
  }
  const opts = parsed;

  const trace = makeTrace(opts.sizeMib);
  const gz = gzipSync(trace, { level: 6 });
  const cap = (opts.sessionCookie ? TIER_LIMITS.free : TIER_LIMITS.anonymous).maxCompressedBytes;
  if (gz.byteLength > cap) throw new Error(`generated gzip exceeds tier cap: ${gz.byteLength} > ${cap}`);
  const sha = sha256Hex(gz);
  console.log(
    `generated trace: ${trace.byteLength} bytes raw, ${gz.byteLength} bytes gzip (${(gz.byteLength / 1024 / 1024).toFixed(2)} MiB), sha256=${sha.slice(0, 12)}…`,
  );

  const checks = await checksumCheck(opts);
  if (!checks.wrongRejected || !checks.rightAccepted) {
    throw new Error("R2 sha256 encoding check failed (see lines above)");
  }

  const uploadStart = performance.now();
  const up = await put(opts, gz, sha, `bench ${opts.sizeMib} MiB`);
  const uploadMs = performance.now() - uploadStart;
  const uploadRequestId = up.headers.get("X-Request-Id") ?? "-";
  if (up.status !== 201) throw new Error(`upload failed: HTTP ${up.status} ${await errorCode(up)}`);
  const upload = UploadResponseSchema.parse(await up.json());
  const uploadBytesPerSec = gz.byteLength / (uploadMs / 1000);
  console.log(
    `PUT /api/v1/uploads ${opts.sizeMib} MiB -> 201 in ${uploadMs.toFixed(0)} ms (${Math.round(uploadBytesPerSec).toLocaleString("en-US")} bytes/s) X-Request-Id=${uploadRequestId} trace=${upload.trace.id}`,
  );

  const viewUrl = await mintViewUrl(opts, upload);
  const ticketPath = new URLSearchParams(new URL(viewUrl).hash.split("?")[1] ?? "").get("url") ?? "";
  if (!/^\/t\/[^/]+\/trace\.json\.gz$/.test(ticketPath)) throw new Error("invalid viewer trace path");

  const getStart = performance.now();
  const view = await fetch(`${opts.viewerOrigin}${ticketPath}`);
  if (view.status !== 200) throw new Error(`GET /t/<ticket>/trace.json.gz failed: HTTP ${view.status}`);
  let received = 0;
  const reader = view.body?.getReader();
  if (!reader) throw new Error("viewer response has no body");
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    received += chunk.value.byteLength;
  }
  const getMs = performance.now() - getStart;
  const viewRequestId = view.headers.get("X-Request-Id") ?? view.headers.get("cf-ray") ?? "-";
  if (received !== gz.byteLength) {
    throw new Error(`viewer streamed ${received} bytes, expected ${gz.byteLength}`);
  }
  const getBytesPerSec = received / (getMs / 1000);
  console.log(
    `GET /t/<ticket>/trace.json.gz ${opts.sizeMib} MiB -> 200 in ${getMs.toFixed(0)} ms (${Math.round(getBytesPerSec).toLocaleString("en-US")} bytes/s) ref=${viewRequestId}`,
  );

  console.log(
    [
      "",
      "CPU-ms (not visible from the client). For each request below, find the event in Workers Logs by X-Request-Id",
      `  PUT  X-Request-Id=${uploadRequestId}`,
      `  GET  ref=${viewRequestId}  (viewer Worker)`,
      "and read `cpuTime` (microseconds). Or stream logs: wrangler tail --env staging --format json | grep <id>",
    ].join("\n"),
  );

  console.log(
    JSON.stringify({
      sizeMib: opts.sizeMib,
      gzipBytes: gz.byteLength,
      checksumWrongRejected: checks.wrongRejected,
      checksumRightAccepted: checks.rightAccepted,
      upload: {
        status: 201,
        ms: Math.round(uploadMs),
        bytesPerSec: Math.round(uploadBytesPerSec),
        requestId: uploadRequestId,
      },
      view: {
        status: 200,
        ms: Math.round(getMs),
        bytesPerSec: Math.round(getBytesPerSec),
        ref: viewRequestId,
      },
    }),
  );
}

main().catch((error: unknown) => {
  if (error instanceof UsageError) {
    console.error(`error: ${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  console.error(`bench failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

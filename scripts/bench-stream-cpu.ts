#!/usr/bin/env node
// Staging benchmark (PLAN §17.1). Self-contained on purpose: runs with plain Node type-stripping, no bundler.
//
//   node --experimental-strip-types scripts/bench-stream-cpu.ts \
//     --app-origin https://staging.example --viewer-origin https://viewer.staging.example \
//     [--size-mib 25] [--raw-mib N] [--concurrency N] [--slow-kib-per-sec N [--slow-clients N]] [--cleanup]
//     [--session-cookie '__Host-vt_session=…'] [--turnstile-token …]
//
// What it does:
//   1. Checksum encoding check: PUT a small trace with a WRONG X-Trace-Sha256 (expect 400 CHECKSUM_MISMATCH), then
//      the right one (expect 201). Proves R2 accepts the `{ sha256 }` hex encoding on the real bucket.
//   2. Throughput: PUT a deterministic ~N MiB gzip trace (expect 201), mint a view ticket, then GET /t/<ticket>/trace.json.gz from
//      the viewer origin and time the full body. Reports wall time and bytes/s.
//      --concurrency sends that many uploads of the same body at once; --slow-kib-per-sec throttles the request body
//      of some or all of them (a slow client); --raw-mib pads the trace with compressible filler up to a raw size.
//      Together they cover what must hold before a tier's per-file cap is raised (PLAN §14.7): many large uploads in
//      one 128 MB isolate, uploads that stay open for minutes, and the largest raw size. (The server does not
//      decompress an upload; it compares the raw size the gzip trailer declares with the raw-size ceiling.)
//   3. CPU-ms and memory are NOT visible from the client. The script prints the X-Request-Id to find the request in
//      Workers Logs (or `wrangler tail`) and the exact steps to read the `cpuTime` and `outcome` fields.
//
// Sizes go up to 90 MiB compressed / 500 MiB raw, above every tier's cap, so a higher cap can be tried before
// TIER_LIMITS changes: a body above the account's current cap is expected to be refused with 413.
//
// Auth: a registered session cookie (`--session-cookie`) is required above the anonymous cap and for
// --concurrency > 1. Anonymous mode (`--turnstile-token`) works only up to that cap and counts against the
// daily anonymous quota (3/day/IP). Every upload counts against the account's daily upload and stored trace limits; pass
// --cleanup to delete the uploaded traces afterwards.

import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { gzipSync } from "node:zlib";
// Direct source imports work with Node's type stripping, but only for files without extensionless imports of their
// own. The contract's Zod schemas are not such a file, so the response shapes are imported as types only and
// `readUpload` / `readViewUrl` check just the fields this script reads.
import { PENDING_UPLOAD_TTL_MS, TIER_LIMITS } from "../packages/contracts/src/limits.ts";
import type {
  PublicShareResponse,
  TicketResponse,
  UploadResponse,
} from "../packages/contracts/src/schemas.ts";

/** The part of an upload response the benchmark uses. */
interface UploadRef {
  trace: Pick<UploadResponse["trace"], "id">;
  shareUrl: UploadResponse["shareUrl"];
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function readUpload(json: string): UploadRef {
  const body: unknown = JSON.parse(json);
  const id = field(field(body, "trace"), "id");
  const shareUrl = field(body, "shareUrl");
  if (typeof id !== "string" || (shareUrl !== null && typeof shareUrl !== "string")) {
    throw new Error("unexpected upload response");
  }
  return { trace: { id }, shareUrl };
}

function readViewUrl(body: unknown): (TicketResponse | PublicShareResponse)["viewUrl"] {
  const viewUrl = field(body, "viewUrl");
  if (typeof viewUrl !== "string") throw new Error("unexpected ticket response");
  return viewUrl;
}

const MIB = 1024 * 1024;
const ANON_MAX_MIB = TIER_LIMITS.anonymous.maxCompressedBytes / MIB;
// Above every tier's cap on purpose (one request body can be about 100 MB): a higher cap is benchmarked before
// TIER_LIMITS is raised.
const BENCH_MAX_MIB = 90;
// The generated body comes out just under the requested size, so the Free cap itself is a safe default.
const DEFAULT_MIB = TIER_LIMITS.free.maxCompressedBytes / MIB;
const BENCH_MAX_RAW_MIB = 500;
// The upload route allows 10 requests per 60 s per account (RL_UPLOAD); a run sends 2 checksum uploads first.
const MAX_CONCURRENCY = 8;
const SMALL_TRACE_KIB = 4;

const USAGE = `Usage: node --experimental-strip-types scripts/bench-stream-cpu.ts --app-origin <url> --viewer-origin <url> [options]

Required:
  --app-origin <url>        API/SPA origin, e.g. https://staging.example
  --viewer-origin <url>     Viewer origin, e.g. https://viewer.staging.example

Options:
  --size-mib <n>            Approximate gzip upload size in MiB (default ${DEFAULT_MIB}, the Free cap; 1..${BENCH_MAX_MIB})
  --raw-mib <n>             Pad the trace with compressible filler to n MiB uncompressed (up to ${BENCH_MAX_RAW_MIB}; default:
                            no padding, about 1.33 x --size-mib)
  --concurrency <n>         Send n uploads of the same body at the same time (default 1; 1..${MAX_CONCURRENCY})
  --slow-kib-per-sec <n>    Slow client: send the request body at n KiB/s
  --slow-clients <n>        How many of the concurrent uploads are slow (default: all, when --slow-kib-per-sec is set)
  --cleanup                 Delete the uploaded traces at the end (registered mode only)
  --session-cookie <value>  Registered session, "__Host-vt_session=<value>" (required above ${ANON_MAX_MIB} MiB)
  --turnstile-token <tok>   Anonymous mode: Turnstile token for PUT /api/v1/uploads (size must be <= ${ANON_MAX_MIB} MiB)
  -h, --help                Show this help

Output is one line per measurement plus a JSON summary on the last line. The exit code is 0 only if every upload
was stored.
CPU-ms and memory: find the request by X-Request-Id in Workers Logs (dashboard, Observability) or run
  pnpm --filter @vt/api exec wrangler tail --env staging --format json
and read the "cpuTime" field (microseconds in Workers Logs) of the PUT /api/v1/uploads and GET /t/:ticket/trace.json.gz
events. An isolate that ran out of memory shows as an event whose "outcome" is "exceededMemory" (the client sees a
5xx or a dropped connection). Concurrent requests usually share one isolate, but that is not guaranteed.
A slow upload must finish within ${PENDING_UPLOAD_TTL_MS / 60_000} minutes (the activation deadline).
Limits to plan for: a run sends 2 + <concurrency> uploads; the route allows 10 per 60 s per account (429 RATE_LIMITED
above that, so leave a minute between runs), and every upload counts against the account's daily upload limit and,
until deleted, its stored trace limit.
`;

interface Options {
  appOrigin: string;
  viewerOrigin: string;
  sizeMib: number;
  rawMib: number | null;
  concurrency: number;
  slowKibPerSec: number | null;
  slowClients: number;
  cleanup: boolean;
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
    if (arg === "--cleanup") {
      values.set("cleanup", "true");
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
    values.set(arg.slice(2), value);
    i++;
  }
  const known = new Set([
    "app-origin",
    "viewer-origin",
    "size-mib",
    "raw-mib",
    "concurrency",
    "slow-kib-per-sec",
    "slow-clients",
    "cleanup",
    "session-cookie",
    "turnstile-token",
  ]);
  for (const key of values.keys()) if (!known.has(key)) throw new UsageError(`unknown option: --${key}`);

  const appOrigin = values.get("app-origin");
  const viewerOrigin = values.get("viewer-origin");
  if (!appOrigin || !viewerOrigin) throw new UsageError("--app-origin and --viewer-origin are required");
  for (const origin of [appOrigin, viewerOrigin]) {
    const url = new URL(origin);
    if (url.pathname !== "/" || url.search || url.hash)
      throw new UsageError(`origin must not include a path: ${origin}`);
  }
  const intOption = (name: string, fallback: number, min: number, max: number): number => {
    const value = Number(values.get(name) ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new UsageError(`--${name} must be an integer between ${min} and ${max}`);
    }
    return value;
  };
  const sizeMib = intOption("size-mib", DEFAULT_MIB, 1, BENCH_MAX_MIB);
  const rawMib = values.has("raw-mib") ? intOption("raw-mib", 0, 1, BENCH_MAX_RAW_MIB) : null;
  const concurrency = intOption("concurrency", 1, 1, MAX_CONCURRENCY);
  const slowKibPerSec = values.has("slow-kib-per-sec")
    ? intOption("slow-kib-per-sec", 0, 1, 1024 * 1024)
    : null;
  if (values.has("slow-clients") && slowKibPerSec === null) {
    throw new UsageError("--slow-clients needs --slow-kib-per-sec");
  }
  const slowClients = slowKibPerSec === null ? 0 : intOption("slow-clients", concurrency, 1, concurrency);
  const sessionCookie = values.get("session-cookie") ?? null;
  const turnstileToken = values.get("turnstile-token") ?? null;
  if (!sessionCookie && !turnstileToken)
    throw new UsageError("pass --session-cookie (registered) or --turnstile-token");
  if (!sessionCookie && sizeMib > ANON_MAX_MIB) {
    throw new UsageError(
      `anonymous uploads are capped at ${ANON_MAX_MIB} MiB; use --session-cookie for ${sizeMib} MiB`,
    );
  }
  if (!sessionCookie && (concurrency > 1 || values.has("cleanup"))) {
    throw new UsageError("--concurrency above 1 and --cleanup need --session-cookie");
  }
  return {
    appOrigin: appOrigin.replace(/\/+$/, ""),
    viewerOrigin: viewerOrigin.replace(/\/+$/, ""),
    sizeMib,
    rawMib,
    concurrency,
    slowKibPerSec,
    slowClients,
    cleanup: values.has("cleanup"),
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
 * output ≈ the raw random length. With `rawMib`, a second event carries repeated filler (which gzip shrinks about
 * 500 times) so the uncompressed size reaches `rawMib`. Built from Buffers: a 500 MiB trace is too close to V8's
 * maximum string length to go through JSON.stringify. The actual sizes are reported.
 */
function makeTrace(sizeMib: number, rawMib: number | null): Buffer {
  const metadata = {
    viztracer_version: "2.0.0",
    viztracer_overflow: false,
    viztracer_base_time_ns: 1734567890123,
  };
  const head = Buffer.from(
    `{"traceEvents":[${JSON.stringify({ ph: "M", pid: 1, tid: 1, name: "process_name", args: { name: "bench" } })},` +
      `{"ph":"X","pid":1,"tid":1,"ts":1000,"dur":500,"name":"bench (bench.py:1)","cat":"FEE","args":{"blob":"`,
  );
  const padHead = Buffer.from(
    `"}},{"ph":"X","pid":1,"tid":1,"ts":2000,"dur":500,"name":"pad (bench.py:2)","cat":"FEE","args":{"pad":"`,
  );
  const tail = Buffer.from(`"}}],"metadata":${JSON.stringify(metadata)}}`);

  const blobLength = (randomBytes: number) => Math.ceil(randomBytes / 3) * 4;
  const fixed = head.byteLength + tail.byteLength;
  let randomBytes = Math.floor(sizeMib * MIB * 0.99);
  let padBytes = 0;
  if (rawMib !== null) {
    padBytes = rawMib * MIB - fixed - padHead.byteLength - blobLength(randomBytes);
    if (padBytes < 0) {
      throw new UsageError(
        `--raw-mib ${rawMib} is below what a ${sizeMib} MiB gzip body decompresses to ` +
          `(about ${Math.ceil((fixed + blobLength(randomBytes)) / MIB)} MiB)`,
      );
    }
    // Leave room in the gzip budget for the compressed filler (gzip shrinks it about 500 times), then top the
    // filler up to the exact raw size.
    randomBytes = Math.max(0, randomBytes - Math.ceil(padBytes / 450));
    padBytes = rawMib * MIB - fixed - padHead.byteLength - blobLength(randomBytes);
  }
  const blob = Buffer.from(
    deterministicBytes(randomBytes, `vt-bench-${sizeMib}`).toString("base64"),
    "latin1",
  );
  return padBytes > 0
    ? Buffer.concat([head, blob, padHead, Buffer.alloc(padBytes, "viztracer "), tail])
    : Buffer.concat([head, blob, tail]);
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
  return errorCodeOf(await res.text());
}

interface PutResult {
  status: number;
  requestId: string;
  body: string;
  ms: number;
}

/**
 * PUT the upload with node:http(s) instead of fetch: the route needs an exact Content-Length, which fetch does not
 * send for a streamed body, and the slow mode has to pace the body itself. `kibPerSec` null sends at full speed.
 */
function put(
  opts: Options,
  gz: Buffer,
  sha: string,
  title: string,
  kibPerSec: number | null = null,
): Promise<PutResult> {
  return new Promise((resolve, reject) => {
    const url = new URL(`${opts.appOrigin}/api/v1/uploads`);
    const start = performance.now();
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "PUT",
      headers: { ...uploadHeaders(opts, sha, title), "Content-Length": String(gz.byteLength) },
    });
    let responded = false;
    let timer: NodeJS.Timeout | null = null;
    const stopPacing = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    req.on("response", (res) => {
      // The server may answer before the body is complete (for example 413); stop sending then.
      responded = true;
      stopPacing();
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const requestId = res.headers["x-request-id"];
        resolve({
          status: res.statusCode ?? 0,
          requestId: typeof requestId === "string" ? requestId : "-",
          body: Buffer.concat(chunks).toString("utf8"),
          ms: performance.now() - start,
        });
        // Answered before the body was complete: drop the connection instead of leaving the request half-sent.
        if (!req.writableEnded) req.destroy();
      });
    });
    req.on("error", (error) => {
      stopPacing();
      if (!responded) reject(error);
    });
    req.on("close", stopPacing);

    if (kibPerSec === null) {
      req.end(gz);
      return;
    }
    const TICK_MS = 100;
    const step = Math.max(1, Math.round((kibPerSec * 1024 * TICK_MS) / 1000));
    let offset = 0;
    timer = setInterval(() => {
      const end = Math.min(offset + step, gz.byteLength);
      req.write(gz.subarray(offset, end));
      offset = end;
      if (offset >= gz.byteLength) {
        stopPacing();
        req.end();
      }
    }, TICK_MS);
  });
}

function errorCodeOf(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === "string" ? parsed.error.code : text.slice(0, 120);
  } catch {
    return text.slice(0, 120);
  }
}

async function checksumCheck(opts: Options): Promise<{ wrongRejected: boolean; rightAccepted: boolean }> {
  const gz = gzipSync(smallTrace());
  const wrong = await put(opts, gz, "0".repeat(64), "bench checksum (wrong)");
  const wrongCode = wrong.status === 400 ? errorCodeOf(wrong.body) : `HTTP ${wrong.status}`;
  const wrongRejected = wrong.status === 400 && wrongCode === "CHECKSUM_MISMATCH";
  console.log(
    `checksum wrong sha256 -> ${wrong.status} ${wrongCode} (${wrongRejected ? "OK" : "UNEXPECTED"}) X-Request-Id=${wrong.requestId}`,
  );

  const right = await put(opts, gz, sha256Hex(gz), "bench checksum (right)");
  const rightAccepted = right.status === 201;
  const rightBody = rightAccepted ? null : errorCodeOf(right.body);
  console.log(
    `checksum right sha256 -> ${right.status}${rightBody ? ` ${rightBody}` : ""} (${rightAccepted ? "OK" : "UNEXPECTED"}) X-Request-Id=${right.requestId}`,
  );
  if (rightAccepted && opts.cleanup) await deleteTrace(opts, readUpload(right.body));
  return { wrongRejected, rightAccepted };
}

/** Best-effort: a trace that could not be deleted is reported, not fatal. */
async function deleteTrace(opts: Options, upload: UploadRef): Promise<void> {
  if (!opts.sessionCookie) return;
  try {
    const res = await fetch(`${opts.appOrigin}/api/v1/traces/${upload.trace.id}`, {
      method: "DELETE",
      headers: { Origin: opts.appOrigin, Cookie: opts.sessionCookie },
    });
    if (!res.ok) console.log(`cleanup: could not delete ${upload.trace.id}: HTTP ${res.status}`);
    else await res.arrayBuffer();
  } catch (error) {
    console.log(
      `cleanup: could not delete ${upload.trace.id}: ${error instanceof Error ? error.message : error}`,
    );
  }
}

interface UploadOutcome {
  index: number;
  slow: boolean;
  status: number | null;
  /** API error code, or the network error, when the upload was not stored. */
  error: string | null;
  ms: number;
  bytesPerSec: number;
  requestId: string;
  upload: UploadRef | null;
}

/** Run one benchmark upload; never rejects, so concurrent uploads all report. */
async function benchUpload(opts: Options, gz: Buffer, sha: string, index: number): Promise<UploadOutcome> {
  const slow = index < opts.slowClients;
  const label = `PUT /api/v1/uploads #${index + 1}${slow ? ` (slow, ${opts.slowKibPerSec} KiB/s)` : ""}`;
  const start = performance.now();
  try {
    const res = await put(
      opts,
      gz,
      sha,
      `bench ${opts.sizeMib} MiB #${index + 1}`,
      slow ? opts.slowKibPerSec : null,
    );
    const base = { index, slow, status: res.status, ms: Math.round(res.ms), requestId: res.requestId };
    if (res.status !== 201) {
      const error = errorCodeOf(res.body);
      console.log(`${label} -> ${res.status} ${error} in ${base.ms} ms X-Request-Id=${res.requestId}`);
      return { ...base, bytesPerSec: 0, error, upload: null };
    }
    const bytesPerSec = Math.round(gz.byteLength / (res.ms / 1000));
    const upload = readUpload(res.body);
    console.log(
      `${label} -> 201 in ${base.ms} ms (${bytesPerSec.toLocaleString("en-US")} bytes/s) X-Request-Id=${res.requestId} trace=${upload.trace.id}`,
    );
    return { ...base, bytesPerSec, error: null, upload };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const ms = Math.round(performance.now() - start);
    console.log(`${label} -> no response after ${ms} ms: ${message}`);
    return { index, slow, status: null, error: message, ms, bytesPerSec: 0, requestId: "-", upload: null };
  }
}

/** Registered: owner ticket endpoint. Anonymous: resolve the share token from the upload response. */
async function mintViewUrl(opts: Options, upload: UploadRef): Promise<string> {
  if (opts.sessionCookie) {
    const res = await fetch(`${opts.appOrigin}/api/v1/traces/${upload.trace.id}/ticket`, {
      method: "POST",
      headers: { Origin: opts.appOrigin, Cookie: opts.sessionCookie },
    });
    if (res.status !== 200) throw new Error(`ticket mint failed: HTTP ${res.status} ${await errorCode(res)}`);
    return readViewUrl(await res.json());
  }
  const token = new URL(upload.shareUrl ?? "").pathname.split("/").at(-1) ?? "";
  const res = await fetch(`${opts.appOrigin}/api/v1/share/${token}`);
  if (res.status !== 200) throw new Error(`share lookup failed: HTTP ${res.status}`);
  return readViewUrl(await res.json());
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === "help") {
    console.log(USAGE);
    return;
  }
  const opts = parsed;

  const trace = makeTrace(opts.sizeMib, opts.rawMib);
  const gz = gzipSync(trace, { level: 6 });
  const rawBytes = trace.byteLength;
  if (gz.byteLength > opts.sizeMib * MIB) {
    throw new Error(
      `generated gzip is larger than --size-mib (${gz.byteLength} bytes): raise --size-mib or lower --raw-mib`,
    );
  }
  const sha = sha256Hex(gz);
  console.log(
    `generated trace: ${rawBytes} bytes raw, ${gz.byteLength} bytes gzip (${(gz.byteLength / MIB).toFixed(2)} MiB), sha256=${sha.slice(0, 12)}…`,
  );
  const tierCap = (opts.sessionCookie ? TIER_LIMITS.free : TIER_LIMITS.anonymous).maxCompressedBytes;
  if (gz.byteLength > tierCap) {
    console.log(
      `note: this body is above the ${tierCap / MIB} MiB cap in this checkout's TIER_LIMITS; the server answers 413 FILE_TOO_LARGE unless its cap for this account is higher`,
    );
  }
  if (opts.slowKibPerSec !== null) {
    const seconds = gz.byteLength / (opts.slowKibPerSec * 1024);
    if (seconds * 1000 > PENDING_UPLOAD_TTL_MS * 0.9) {
      throw new UsageError(
        `at ${opts.slowKibPerSec} KiB/s this body takes about ${Math.ceil(seconds / 60)} minutes, past the ` +
          `${PENDING_UPLOAD_TTL_MS / 60_000}-minute activation deadline; raise --slow-kib-per-sec or lower --size-mib`,
      );
    }
    console.log(
      `slow clients: ${opts.slowClients} of ${opts.concurrency}, about ${Math.ceil(seconds)} s each`,
    );
  }

  const checks = await checksumCheck(opts);
  if (!checks.wrongRejected || !checks.rightAccepted) {
    throw new Error("R2 sha256 encoding check failed (see lines above)");
  }

  const wallStart = performance.now();
  const outcomes = await Promise.all(
    Array.from({ length: opts.concurrency }, (_, index) => benchUpload(opts, gz, sha, index)),
  );
  const wallMs = Math.round(performance.now() - wallStart);
  const stored = outcomes.flatMap((o) => (o.upload ? [{ outcome: o, upload: o.upload }] : []));
  const failed = outcomes.length - stored.length;
  if (opts.concurrency > 1) {
    console.log(`${stored.length} of ${outcomes.length} concurrent uploads stored in ${wallMs} ms`);
  }
  const uploadsSummary = outcomes.map(({ upload: _upload, ...rest }) => rest);
  const cleanup = async () => {
    if (opts.cleanup) await Promise.all(stored.map((s) => deleteTrace(opts, s.upload)));
  };
  // Headline numbers and the view check use a full-speed upload when there is one.
  const first = stored.find((s) => !s.outcome.slow) ?? stored[0];
  if (!first) {
    console.log(
      JSON.stringify({ sizeMib: opts.sizeMib, gzipBytes: gz.byteLength, rawBytes, uploads: uploadsSummary }),
    );
    throw new Error("no upload was stored (see lines above)");
  }
  const upload = first.upload;
  const uploadMs = first.outcome.ms;
  const uploadBytesPerSec = first.outcome.bytesPerSec;
  const uploadRequestId = first.outcome.requestId;

  let viewRequestId = "-";
  let getMs = 0;
  let getBytesPerSec = 0;
  try {
    ({ viewRequestId, getMs, getBytesPerSec } = await timeView(opts, upload, gz.byteLength));
  } finally {
    await cleanup();
  }

  console.log(
    [
      "",
      "CPU-ms and memory (not visible from the client). Find each request in Workers Logs by X-Request-Id",
      ...outcomes.map((o) => `  PUT #${o.index + 1}  X-Request-Id=${o.requestId}${o.slow ? "  (slow)" : ""}`),
      `  GET  ref=${viewRequestId}  (viewer Worker)`,
      'and read `cpuTime` (microseconds) and `outcome` ("exceededMemory" means the isolate ran out of memory).',
      "Or stream logs: wrangler tail --env staging --format json | grep <id>",
    ].join("\n"),
  );

  console.log(
    JSON.stringify({
      sizeMib: opts.sizeMib,
      gzipBytes: gz.byteLength,
      rawBytes,
      concurrency: opts.concurrency,
      slowKibPerSec: opts.slowKibPerSec,
      slowClients: opts.slowClients,
      checksumWrongRejected: checks.wrongRejected,
      checksumRightAccepted: checks.rightAccepted,
      upload: {
        status: 201,
        ms: Math.round(uploadMs),
        bytesPerSec: Math.round(uploadBytesPerSec),
        requestId: uploadRequestId,
      },
      uploads: uploadsSummary,
      uploadsWallMs: wallMs,
      view: {
        status: 200,
        ms: Math.round(getMs),
        bytesPerSec: Math.round(getBytesPerSec),
        ref: viewRequestId,
      },
    }),
  );
  if (failed > 0)
    throw new Error(`${failed} of ${outcomes.length} uploads were not stored (see lines above)`);
}

/** Mint a view ticket for `upload` and time streaming the whole object back from the viewer origin. */
async function timeView(
  opts: Options,
  upload: UploadRef,
  expectedBytes: number,
): Promise<{ viewRequestId: string; getMs: number; getBytesPerSec: number }> {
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
  if (received !== expectedBytes) {
    throw new Error(`viewer streamed ${received} bytes, expected ${expectedBytes}`);
  }
  const getBytesPerSec = received / (getMs / 1000);
  console.log(
    `GET /t/<ticket>/trace.json.gz ${opts.sizeMib} MiB -> 200 in ${getMs.toFixed(0)} ms (${Math.round(getBytesPerSec).toLocaleString("en-US")} bytes/s) ref=${viewRequestId}`,
  );
  return { viewRequestId, getMs, getBytesPerSec };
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

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { chromium } from "@playwright/test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API_DIR = path.join(ROOT, "apps/api");
const VIEWER_DIR = path.join(ROOT, "apps/viewer");
const WEB_DIST = path.join(ROOT, "apps/web/dist");
const API_CONFIG = path.join(API_DIR, "wrangler.jsonc");
const VIEWER_CONFIG = path.join(VIEWER_DIR, "wrangler.jsonc");
const API_ORIGIN = "http://localhost:8787";
const VIEWER_ORIGIN = "http://localhost:8788";
const TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA";
const STARTED_AT = Date.now();

const checks = [];
const children = [];
const tempPaths = [];
let browser;
let createdDist = false;

function check(name, ok, detail = "") {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) throw new Error(`${name}${detail ? `: ${detail}` : ""}`);
}

function parseVars(text) {
  const entries = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match?.[1] && match[2] !== undefined) entries.set(match[1], match[2]);
  }
  return entries;
}

function renderVars(entries) {
  return `${[...entries].map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
}

async function ensureDevVars() {
  const apiVarsPath = path.join(API_DIR, ".dev.vars");
  const viewerVarsPath = path.join(VIEWER_DIR, ".dev.vars");
  let apiVars;
  if (existsSync(apiVarsPath)) {
    apiVars = parseVars(await readFile(apiVarsPath, "utf8"));
  } else {
    apiVars = parseVars(await readFile(path.join(API_DIR, ".dev.vars.example"), "utf8"));
    await writeFile(apiVarsPath, renderVars(apiVars), { flag: "wx" });
    tempPaths.push(apiVarsPath);
  }
  if (apiVars.get("TURNSTILE_SECRET_KEY") !== TURNSTILE_TEST_SECRET) {
    throw new Error(`Set TURNSTILE_SECRET_KEY to the documented local test secret in ${apiVarsPath}`);
  }
  const ticketKeys = apiVars.get("TICKET_HMAC_KEYS");
  if (!ticketKeys) throw new Error(`Missing TICKET_HMAC_KEYS in ${apiVarsPath}`);

  let viewerVars;
  if (existsSync(viewerVarsPath)) {
    viewerVars = parseVars(await readFile(viewerVarsPath, "utf8"));
    if (viewerVars.get("TICKET_HMAC_KEYS") !== ticketKeys) {
      throw new Error(`API and viewer TICKET_HMAC_KEYS must match in local .dev.vars files`);
    }
  } else {
    viewerVars = parseVars(await readFile(path.join(VIEWER_DIR, ".dev.vars.example"), "utf8"));
    viewerVars.set("TICKET_HMAC_KEYS", ticketKeys);
    await writeFile(viewerVarsPath, renderVars(viewerVars), { flag: "wx" });
    tempPaths.push(viewerVarsPath);
  }
}

function appendOutput(target, chunk) {
  target.output = `${target.output}${chunk.toString()}`.slice(-12000);
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? ROOT,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const capture = { output: "" };
    child.stdout.on("data", (chunk) => appendOutput(capture, chunk));
    child.stderr.on("data", (chunk) => appendOutput(capture, chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(capture.output);
      else reject(new Error(`${command} ${args.join(" ")} exited ${code}\n${capture.output}`));
    });
  });
}

function startWorker(label, args, cwd) {
  const child = spawn("pnpm", ["exec", "wrangler", "dev", ...args], {
    cwd,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const capture = { label, child, output: "" };
  child.stdout.on("data", (chunk) => appendOutput(capture, chunk));
  child.stderr.on("data", (chunk) => appendOutput(capture, chunk));
  children.push(capture);
  return capture;
}

async function waitForResponse(url, expectedStatus, processHandle, timeoutMs = 120_000) {
  const expiresAt = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < expiresAt) {
    if (processHandle.child.exitCode !== null) {
      throw new Error(`${processHandle.label} exited early\n${processHandle.output}`);
    }
    try {
      const response = await fetch(url);
      if (response.status === expectedStatus) return response;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${url} (${lastError})\n${processHandle.output}`);
}

async function stopWorkers() {
  for (const item of children) {
    if (item.child.exitCode !== null) continue;
    try {
      if (item.child.pid) process.kill(-item.child.pid, "SIGTERM");
      else item.child.kill("SIGTERM");
    } catch {
      item.child.kill("SIGTERM");
    }
  }
  await Promise.all(
    children.map(
      (item) =>
        new Promise((resolve) => {
          if (item.child.exitCode !== null) return resolve();
          const timeout = setTimeout(() => {
            try {
              if (item.child.pid) process.kill(-item.child.pid, "SIGKILL");
              else item.child.kill("SIGKILL");
            } catch {
              item.child.kill("SIGKILL");
            }
            resolve();
          }, 5000);
          item.child.once("close", () => {
            clearTimeout(timeout);
            resolve();
          });
        }),
    ),
  );
}

function makeTrace() {
  const sourcePath = "/tmp/viztracer-smoke/main.py";
  const source = "def main():\n    return 'source panel verified'\n";
  const functionName = `main (${sourcePath}:1)`;
  return {
    traceEvents: [
      { ph: "M", pid: 4242, tid: 4242, name: "process_name", args: { name: "SmokeTrace" } },
      { ph: "M", pid: 4242, tid: 4242, name: "thread_name", args: { name: "MainThread" } },
      { pid: 4242, tid: 4242, ts: 1000, dur: 8000, name: functionName, ph: "X", cat: "FEE" },
    ],
    metadata: {
      viztracer_version: "2.0.0",
      viztracer_overflow: false,
      viztracer_base_time_ns: 1734567890123,
      viztracer_file_info: {
        files: { [sourcePath]: [source, 2] },
        functions: { [functionName]: [sourcePath, 1] },
      },
    },
  };
}

function getTicketPath(viewUrl) {
  const url = new URL(viewUrl);
  const queryIndex = url.hash.indexOf("?");
  if (queryIndex < 0) throw new Error("share response viewUrl has no Perfetto URL fragment");
  const target = new URLSearchParams(url.hash.slice(queryIndex + 1)).get("url");
  if (!target || !/^\/t\/[^/]+\/trace\.json\.gz$/.test(target)) {
    throw new Error("share response viewUrl has no viewer trace target");
  }
  return target;
}

async function main() {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "vt-smoke-slice-"));
  tempPaths.push(tempDir);
  const stateDir = path.join(tempDir, "wrangler-state");
  await mkdir(stateDir, { recursive: true });

  await ensureDevVars();
  if (!existsSync(WEB_DIST)) {
    await mkdir(WEB_DIST, { recursive: true });
    await writeFile(
      path.join(WEB_DIST, "index.html"),
      `<!doctype html><html><head><title>VizTracer</title><meta name="description" content="Smoke test"><meta property="og:title" content="VizTracer"><meta property="og:description" content="Smoke test"><meta name="twitter:title" content="VizTracer"><meta name="twitter:description" content="Smoke test"></head><body><div id="root"></div></body></html>\n`,
      { flag: "wx" },
    );
    createdDist = true;
  }

  const migrationOutput = await runCommand(
    "pnpm",
    [
      "exec",
      "wrangler",
      "d1",
      "migrations",
      "apply",
      "DB",
      "--local",
      "--config",
      API_CONFIG,
      "--persist-to",
      stateDir,
    ],
    { cwd: API_DIR },
  );
  console.log(
    `D1 migrations applied locally${migrationOutput.includes("No migrations") ? " (no new migrations)" : ""}`,
  );

  const api = startWorker(
    "API Worker",
    ["--config", API_CONFIG, "--persist-to", stateDir, "--port", "8787", "--ip", "127.0.0.1"],
    API_DIR,
  );
  await waitForResponse(`${API_ORIGIN}/api/v1/me`, 200, api);
  const viewer = startWorker(
    "Viewer Worker",
    ["--config", VIEWER_CONFIG, "--persist-to", stateDir, "--port", "8788", "--ip", "127.0.0.1"],
    VIEWER_DIR,
  );
  await waitForResponse(`${VIEWER_ORIGIN}/perfetto/`, 200, viewer);
  check(
    "API and viewer Workers start on local origins",
    true,
    `startup ${(Date.now() - STARTED_AT).toFixed(0)} ms`,
  );

  const perfettoIndex = await fetch(`${VIEWER_ORIGIN}/perfetto/`);
  check(
    "Perfetto index uses strict HTTP CSP and short cache",
    perfettoIndex.status === 200 &&
      perfettoIndex.headers.get("Cache-Control") === "public, max-age=300, stale-while-revalidate=86400" &&
      perfettoIndex.headers.get("Content-Security-Policy")?.includes("connect-src 'self' blob: data:") ===
        true &&
      !perfettoIndex.headers.get("Content-Security-Policy")?.includes("127.0.0.1"),
    `HTTP ${perfettoIndex.status}`,
  );
  const unknownViewerPath = await fetch(`${VIEWER_ORIGIN}/not-found`);
  check(
    "viewer 404 keeps default security headers and does not set cookies",
    unknownViewerPath.status === 404 &&
      unknownViewerPath.headers.get("Content-Security-Policy") ===
        "default-src 'none'; frame-ancestors 'none'" &&
      unknownViewerPath.headers.get("X-Content-Type-Options") === "nosniff" &&
      unknownViewerPath.headers.get("Referrer-Policy") === "no-referrer" &&
      unknownViewerPath.headers.get("Strict-Transport-Security") === "max-age=31536000; includeSubDomains" &&
      !unknownViewerPath.headers.has("Set-Cookie"),
    `HTTP ${unknownViewerPath.status}`,
  );
  const invalidTicket = await fetch(`${VIEWER_ORIGIN}/t/not-a-valid-ticket/trace.json.gz`);
  check(
    "invalid viewer ticket is denied with default CSP",
    invalidTicket.status === 403 &&
      invalidTicket.headers.get("Content-Security-Policy") === "default-src 'none'; frame-ancestors 'none'" &&
      !invalidTicket.headers.has("Set-Cookie"),
    `HTTP ${invalidTicket.status}`,
  );

  const me = await fetch(`${API_ORIGIN}/api/v1/me`);
  check("GET /api/v1/me is registered and anonymous", me.status === 200, `HTTP ${me.status}`);

  const traceText = JSON.stringify(makeTrace());
  const compressed = gzipSync(Buffer.from(traceText));
  const hash = createHash("sha256").update(compressed).digest("hex");
  const metadata = {
    title: "S1.5 vertical slice smoke",
    description: "Local upload-to-Perfetto smoke test",
    tags: ["smoke"],
    hasSourceCode: true,
    isScrubbed: false,
    summary: {
      eventCount: 3,
      durationMs: 8,
      processCount: 1,
      threadCount: 1,
      viztracerVersion: "2.0.0",
      overflow: false,
    },
  };
  const upload = await fetch(`${API_ORIGIN}/api/v1/uploads`, {
    method: "PUT",
    headers: {
      Origin: API_ORIGIN,
      "Content-Type": "application/gzip",
      "Content-Length": String(compressed.byteLength),
      "X-Trace-Meta": Buffer.from(JSON.stringify(metadata)).toString("base64url"),
      "X-Trace-Sha256": hash,
      "X-Turnstile-Token": "XXXX.DUMMY.TOKEN.XXXX",
    },
    body: compressed,
  });
  const uploadBody = await upload.json();
  check(
    "anonymous PUT /api/v1/uploads persists the gzip trace",
    upload.status === 201,
    `HTTP ${upload.status}`,
  );
  if (upload.status !== 201) throw new Error(JSON.stringify(uploadBody));

  const shareToken = new URL(uploadBody.shareUrl).pathname.split("/").at(-1);
  if (!shareToken) throw new Error("upload response did not include an anonymous share URL");
  const shared = await fetch(`${API_ORIGIN}/api/v1/share/${encodeURIComponent(shareToken)}`);
  const shareBody = await shared.json();
  check("GET /api/v1/share/:token mints a view ticket", shared.status === 200, `HTTP ${shared.status}`);
  if (shared.status !== 200) throw new Error(JSON.stringify(shareBody));

  const ticketPath = getTicketPath(shareBody.viewUrl);
  const rawTrace = await fetch(`${VIEWER_ORIGIN}${ticketPath}`);
  const rawBytes = Buffer.from(await rawTrace.arrayBuffer());
  check(
    "viewer /t/:ticket/trace.json.gz streams gzip without Content-Encoding",
    rawTrace.status === 200 && rawTrace.headers.get("Content-Encoding") === null,
    `HTTP ${rawTrace.status}; Content-Encoding=${rawTrace.headers.get("Content-Encoding") ?? "<absent>"}`,
  );
  check(
    "viewer trace response is gzip and includes source metadata",
    rawTrace.headers.get("Content-Type") === "application/gzip" &&
      gunzipSync(rawBytes).toString("utf8").includes("viztracer_file_info"),
    rawTrace.headers.get("Content-Type") ?? "missing content type",
  );

  const browserRequests = new Set();
  const loopbackProbeRequests = new Set();
  const blockedLoopbackMessages = [];
  const pageErrors = [];
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol === "data:" || url.protocol === "blob:") return;
    if (url.hostname === "127.0.0.1" && url.port === "9001") loopbackProbeRequests.add(url.href);
    if (url.hostname !== "localhost" || !["8787", "8788"].includes(url.port)) browserRequests.add(url.origin);
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (text.includes("http://127.0.0.1:9001") && text.includes("Content Security Policy")) {
      blockedLoopbackMessages.push(text);
    } else if (text.includes("invalid source") && text.includes("http://[::1]:*")) {
      blockedLoopbackMessages.push(text);
    } else {
      pageErrors.push(text);
    }
  });
  await page.goto(shareBody.viewUrl, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await page.waitForTimeout(12_000);

  const canvases = await page.locator("canvas").evaluateAll((items) =>
    items
      .map((canvas) => {
        const rect = canvas.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      })
      .filter((rect) => rect.width > 100 && rect.height > 20),
  );
  const codePanel = page.locator("pre.language-py");
  for (const canvas of canvases) {
    const x = canvas.x + Math.min(canvas.width - 2, canvas.width * 0.65);
    const y = canvas.y + canvas.height / 2;
    await page.mouse.click(x, y);
    await page.waitForTimeout(400);
    if ((await codePanel.count()) > 0) break;
  }
  if ((await codePanel.count()) === 0) {
    const snapshot = await page.evaluate(() => ({
      title: document.title,
      body: document.body.textContent?.slice(0, 4000) ?? "",
      canvasCount: document.querySelectorAll("canvas").length,
      elements: [...document.querySelectorAll("*")]
        .slice(0, 80)
        .map(
          (element) =>
            `${element.tagName.toLowerCase()}#${element.id}.${String(element.className).slice(0, 50)}`,
        ),
    }));
    throw new Error(
      `Perfetto did not render a source-code panel after clicking ${canvases.length} canvas(es). UI: ${JSON.stringify(snapshot)}`,
    );
  }
  await mkdir(path.join(ROOT, "test-results"), { recursive: true });
  await page.screenshot({ path: path.join(ROOT, "test-results/smoke-slice.png"), fullPage: true });
  const sourceText = (await codePanel.allTextContents()).join("\n");
  check(
    "Perfetto loads the trace and renders embedded Python source",
    sourceText.includes("source panel verified"),
    sourceText.slice(0, 120),
  );
  check(
    "browser makes no requests outside the two local Workers",
    browserRequests.size === 0,
    [...browserRequests].join(", ") || "only localhost:8787 and localhost:8788",
  );
  check(
    "browser sends no 127.0.0.1:9001 status request",
    loopbackProbeRequests.size === 0,
    blockedLoopbackMessages.length > 0
      ? `Perfetto probe blocked by HTTP CSP (${blockedLoopbackMessages.length} console messages)`
      : "no loopback probe attempted",
  );
  check(
    "browser has no unexpected page or console errors",
    pageErrors.length === 0,
    pageErrors.slice(0, 4).join(" | ") || "none",
  );

  console.log(
    `PASS vertical slice: upload → D1/R2 → share ticket → /t/:ticket/trace.json.gz → Perfetto source panel (${((Date.now() - STARTED_AT) / 1000).toFixed(1)} s)`,
  );
}

try {
  await main();
} catch (error) {
  console.error(
    `FAIL vertical slice: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  );
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => undefined);
  await stopWorkers();
  if (createdDist) await rm(WEB_DIST, { recursive: true, force: true });
  for (const file of tempPaths.reverse())
    await rm(file, { recursive: true, force: true }).catch(() => undefined);
  console.log(`Smoke checks: ${checks.filter((item) => item.ok).length}/${checks.length} passed`);
}

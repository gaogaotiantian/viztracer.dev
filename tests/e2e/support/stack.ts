// Local two-origin stack for Playwright: SPA build (temp outDir) + API Worker + viewer Worker, sharing one
// `--persist-to` state dir (D1 + R2). Ports 8797/8798 are reserved for this suite (M4 uses 8787/8788).
import { type ChildProcess, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const API_DIR = path.join(ROOT, "apps/api");
const VIEWER_DIR = path.join(ROOT, "apps/viewer");
const WEB_DIR = path.join(ROOT, "apps/web");
const API_CONFIG = path.join(API_DIR, "wrangler.jsonc");
const VIEWER_CONFIG = path.join(VIEWER_DIR, "wrangler.jsonc");

export const APP_PORT = 8797;
export const VIEWER_PORT = 8798;
// Distinct hosts (not just ports): cookies are host-scoped, so only separate hosts prove the session cookie never
// reaches the viewer, as with `<domain>` vs `viewer.<domain>` in production. Chromium maps *.localhost to loopback
// (see playwright.config.ts host-resolver rules); Node-side calls use the direct 127.0.0.1 URLs below.
export const APP_ORIGIN = `http://app.localhost:${APP_PORT}`;
export const VIEWER_ORIGIN = `http://viewer.localhost:${VIEWER_PORT}`;
export const APP_DIRECT = `http://127.0.0.1:${APP_PORT}`;
export const VIEWER_DIRECT = `http://127.0.0.1:${VIEWER_PORT}`;

/** Rewrites an app/viewer URL to its direct loopback URL for Node `fetch` (which can't resolve *.localhost here). */
export function direct(url: string): string {
  return url.replace(APP_ORIGIN, APP_DIRECT).replace(VIEWER_ORIGIN, VIEWER_DIRECT);
}
export const SESSION_COOKIE_NAME = "__Host-vt_session";
/** Cloudflare's documented Turnstile test secret: the server accepts any token (no real Turnstile needed). */
export const TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA";
/** Registered user seeded into the local D1 (Better Auth session row + signed cookie). */
export const E2E_USER_ID = "usr_e2e_registered";

const BETTER_AUTH_SECRET = "e2e-better-auth-secret-0123456789abcdef";
const TICKET_HMAC_KEYS =
  "k1:e2e-ticket-signing-secret-k1-0123456789abcdef,k0:e2e-ticket-signing-secret-k0-0123456789abcdef";

export interface Stack {
  /** `__Host-vt_session=<value>` for {@link E2E_USER_ID} (value URL-encoded, as Better Auth sets it). */
  sessionCookie: string;
  stop(): Promise<void>;
}

/** Shared by the API and viewer env files. Only test values; never real secrets. */
function sharedSecrets(): Record<string, string> {
  return {
    BETTER_AUTH_SECRET,
    TICKET_HMAC_KEYS,
    IP_HASH_SALT: "e2e-ip-hash-salt",
  };
}

function renderEnv(entries: Record<string, string>): string {
  return `${Object.entries(entries)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n")}\n`;
}

function runToCompletion(
  command: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string> },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk: Buffer) => {
      output = `${output}${chunk.toString()}`.slice(-16_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${command} ${args.join(" ")} exited ${code}\n${output}`));
    });
  });
}

interface Worker {
  label: string;
  child: ChildProcess;
  output: string;
}

function startWorker(label: string, args: string[], cwd: string, workers: Worker[]): Worker {
  const child = spawn("pnpm", ["exec", "wrangler", "dev", ...args], {
    cwd,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const worker: Worker = { label, child, output: "" };
  const append = (chunk: Buffer) => {
    worker.output = `${worker.output}${chunk.toString()}`.slice(-16_000);
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  workers.push(worker);
  return worker;
}

async function waitForStatus(
  url: string,
  status: number,
  worker: Worker,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "no response";
  while (Date.now() < deadline) {
    if (worker.child.exitCode !== null) {
      throw new Error(`${worker.label} exited early\n${worker.output}`);
    }
    try {
      const res = await fetch(url, { redirect: "manual" });
      if (res.status === status) return;
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${url} (${last})\n${worker.output}`);
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    child.kill(signal);
  }
}

async function stopWorkers(workers: Worker[]): Promise<void> {
  await Promise.all(
    workers.map(
      (w) =>
        new Promise<void>((resolve) => {
          if (w.child.exitCode !== null) return resolve();
          const timer = setTimeout(() => {
            killGroup(w.child, "SIGKILL");
            resolve();
          }, 8_000);
          w.child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
          killGroup(w.child, "SIGTERM");
        }),
    ),
  );
}

/** Better Auth cookie format used by M1 (`token.base64(HMAC-SHA256(secret, token))`, URL-encoded). */
function signedSessionCookie(token: string): string {
  const sig = createHmac("sha256", BETTER_AUTH_SECRET).update(token).digest("base64");
  return encodeURIComponent(`${token}.${sig}`);
}

/**
 * Builds the SPA into `outDir` with the e2e viewer origin (never touches apps/web/dist, which other stages use),
 * migrates the local D1 in `stateDir`, seeds one registered user + session, and starts both Workers.
 */
export async function startStack(): Promise<Stack> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "vt-e2e-"));
  const stateDir = path.join(tempDir, "state");
  const webOut = path.join(tempDir, "web-dist");
  const workers: Worker[] = [];
  let sessionToken = "";
  try {
    await mkdir(stateDir, { recursive: true });
    const apiEnv = path.join(tempDir, "api.env");
    const viewerEnv = path.join(tempDir, "viewer.env");
    await writeFile(apiEnv, renderEnv({ ...sharedSecrets(), TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET }), {
      flag: "wx",
    });
    await writeFile(viewerEnv, renderEnv(sharedSecrets()), { flag: "wx" });

    const origins = ["--var", `APP_ORIGIN:${APP_ORIGIN}`, "--var", `VIEWER_ORIGIN:${VIEWER_ORIGIN}`];

    // 1. SPA build against the e2e origins (used for the OG image and _headers CSP frame-src).
    await runToCompletion("pnpm", ["exec", "vite", "build", "--outDir", webOut, "--emptyOutDir"], {
      cwd: WEB_DIR,
      env: {
        VITE_APP_ORIGIN: APP_ORIGIN,
        VITE_VIEWER_ORIGIN: VIEWER_ORIGIN,
        VITE_ALLOW_TEST_TURNSTILE: "1",
        VITE_TURNSTILE_SITE_KEY: "",
      },
    });
    if (!existsSync(path.join(webOut, "index.html"))) throw new Error("SPA build produced no index.html");

    // 2. Migrate and seed the local D1 before any Worker starts.
    await runToCompletion(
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
    sessionToken = `e2e_${randomBytes(24).toString("hex")}`;
    const token = sessionToken;
    const now = Date.now();
    const seedSql = path.join(tempDir, "seed.sql");
    await writeFile(
      seedSql,
      [
        `INSERT INTO users (id, name, email, email_verified, image, created_at, updated_at) VALUES ('${E2E_USER_ID}', 'E2E User', 'e2e-user@example.test', 1, NULL, ${now}, ${now});`,
        `INSERT INTO user_profiles (user_id, status, tier, quota_used_bytes, quota_trace_count, updated_at) VALUES ('${E2E_USER_ID}', 'active', 'free', 0, 0, ${now});`,
        `INSERT INTO sessions (id, user_id, token, expires_at, created_at, updated_at) VALUES ('sess_${token}', '${E2E_USER_ID}', '${token}', ${now + 86_400_000}, ${now}, ${now});`,
      ].join("\n"),
    );
    await runToCompletion(
      "pnpm",
      [
        "exec",
        "wrangler",
        "d1",
        "execute",
        "DB",
        "--local",
        "--config",
        API_CONFIG,
        "--persist-to",
        stateDir,
        "--file",
        seedSql,
      ],
      { cwd: API_DIR },
    );

    // 3. Both Workers share the state dir (D1 + R2 buckets named vt-traces-local).
    const api = startWorker(
      "API Worker",
      [
        "--config",
        API_CONFIG,
        "--persist-to",
        stateDir,
        "--port",
        String(APP_PORT),
        "--ip",
        "127.0.0.1",
        "--assets",
        webOut,
        "--env-file",
        apiEnv,
        ...origins,
      ],
      API_DIR,
      workers,
    );
    await waitForStatus(`${APP_DIRECT}/api/v1/me`, 200, api);
    const viewer = startWorker(
      "Viewer Worker",
      [
        "--config",
        VIEWER_CONFIG,
        "--persist-to",
        stateDir,
        "--port",
        String(VIEWER_PORT),
        "--ip",
        "127.0.0.1",
        "--env-file",
        viewerEnv,
        ...origins,
      ],
      VIEWER_DIR,
      workers,
    );
    await waitForStatus(`${VIEWER_DIRECT}/perfetto/`, 200, viewer);
  } catch (error) {
    await stopWorkers(workers);
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }

  return {
    sessionCookie: `${SESSION_COOKIE_NAME}=${signedSessionCookie(sessionToken)}`,
    async stop() {
      await stopWorkers(workers);
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}

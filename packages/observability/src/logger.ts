import type { ObservabilitySink } from "@vt/contracts";

// Redacting JSON-line logger (PLAN §7.3 log hygiene). workerd-safe: only `console` + plain JS.

export const REDACTED = "[redacted]";

/** Object keys whose values are always replaced (share/delete tokens, tickets, cookies, auth headers, secrets). */
const SENSITIVE_KEY =
  /token|ticket|cookie|authorization|secret|password|passwd|api[-_]?key|signature|hmac|credential|bearer|session/i;

// Ticket wire format `v1.<kid>.<payload>.<mac>`.
const TICKET_RE = /\bv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
// `/s/<token>`, `/api/v1/share/<token>`, `/dl/<ticket>`, `/t/<ticket>` (but not `/t/tr_<trace id>`, which is a
// public app route).
const URL_SECRET_RE =
  /(\/(?:s|api\/v1\/share|dl|t(?!\/tr_[0-9A-Za-z_-]{10,32}(?![0-9A-Za-z_-])))\/)[^/\s?#"'&]+/g;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
// Personal Access Tokens (`vt_pat_<base64url>`), wherever they appear.
const PAT_RE = /vt_pat_[A-Za-z0-9_-]+/g;

export function redactString(s: string): string {
  return s
    .replace(TICKET_RE, REDACTED)
    .replace(URL_SECRET_RE, `$1${REDACTED}`)
    .replace(BEARER_RE, `$1 ${REDACTED}`)
    .replace(PAT_RE, REDACTED);
}

const MAX_DEPTH = 8;

/** Deep-redact arbitrary log fields. Returns a JSON-safe copy; never mutates the input. */
export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") {
    return typeof value === "bigint" ? value.toString() : value;
  }
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (value instanceof Error) {
    return { name: redactString(value.name), message: redactString(value.message) };
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    // Keys are redacted too (a secret used as a map key), but classified by their original name.
    out[redactString(k)] =
      SENSITIVE_KEY.test(k) && v !== null && v !== undefined ? REDACTED : redact(v, depth + 1);
  }
  return out;
}

export type LogLevel = "info" | "warn" | "error";

export interface Logger {
  log: ObservabilitySink["log"];
}

export interface LoggerOptions {
  /** Fields merged into every line (e.g. `{ service: "api" }`). Redacted too. */
  base?: Record<string, unknown>;
  now?: () => number;
}

/** One JSON object per line via `console.log` (Workers Logs indexes the fields). */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const now = opts.now ?? Date.now;
  return {
    log(level, msg, fields) {
      try {
        const line = redact({ ...opts.base, ...fields, level, msg: redactString(msg), ts: now() });
        console.log(JSON.stringify(line));
      } catch {
        // logging must never throw
      }
    },
  };
}

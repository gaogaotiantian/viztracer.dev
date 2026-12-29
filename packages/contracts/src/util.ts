// Pure helpers. Must work in browsers, Node 22 and workerd: only Web APIs (crypto, TextEncoder, btoa/atob).

// ---------------------------------------------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------------------------------------------

/** 'YYYY-MM-DD' (UTC) for an epoch-millisecond timestamp. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 'YYYY-MM-DDTHH' (UTC) for an epoch-millisecond timestamp. */
export function utcHour(ms: number): string {
  return new Date(ms).toISOString().slice(0, 13);
}

export type Clock = () => number;

// ---------------------------------------------------------------------------------------------------------------
// base64url / hashing / random
// ---------------------------------------------------------------------------------------------------------------

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Throws `TypeError` on characters outside the base64url alphabet. */
export function base64UrlDecode(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new TypeError("invalid base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function utf8Encode(s: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(s);
}

/** Random token of `bytes` random bytes, base64url. Default 16 bytes (128 bit) → 22 chars (share/delete tokens). */
export function randomToken(bytes = 16): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64UrlEncode(buf);
}

export function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

/** Lowercase hex SHA-256 via SubtleCrypto. Strings are hashed as UTF-8. */
export async function sha256Hex(data: Uint8Array<ArrayBuffer> | ArrayBuffer | string): Promise<string> {
  const input = typeof data === "string" ? utf8Encode(data) : data;
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", input)));
}

// ---------------------------------------------------------------------------------------------------------------
// IDs & R2 keys
// ---------------------------------------------------------------------------------------------------------------

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 26-char ULID (48-bit ms timestamp + 80 random bits, Crockford base32). Not monotonic within a millisecond. */
export function ulid(nowMs: number = Date.now()): string {
  let t = nowMs;
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD.charAt(t % 32) + time;
    t = Math.floor(t / 32);
  }
  const rnd = new Uint8Array(16);
  crypto.getRandomValues(rnd);
  let rand = "";
  for (let i = 0; i < 16; i++) rand += CROCKFORD.charAt((rnd[i] ?? 0) & 31);
  return time + rand;
}

export type IdPrefix = "tr" | "rep" | "aud" | "tok" | "ent";

/** `tr_<ulid>` | `rep_<ulid>` | `aud_<ulid>` | `tok_<ulid>`. `tr_` ids satisfy `TicketPayloadSchema.key`'s `tr_[0-9A-Za-z_-]{10,32}`. */
export function newId(prefix: IdPrefix, nowMs: number = Date.now()): string {
  return `${prefix}_${ulid(nowMs)}`;
}

export type R2KeyKind = "anon" | "traces" | "quarantine";
const TRACE_ID_RE = /^tr_[0-9A-Za-z_-]{10,32}$/;

/** `anon/tr_*.json.gz` | `traces/tr_*.json.gz` | `quarantine/tr_*.json.gz`. */
export function r2KeyFor(kind: R2KeyKind, traceId: string): string {
  if (!TRACE_ID_RE.test(traceId)) throw new TypeError("invalid trace id");
  return `${kind}/${traceId}.json.gz`;
}

// ---------------------------------------------------------------------------------------------------------------
// IP prefix normalization
// ---------------------------------------------------------------------------------------------------------------

function parseIPv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1, 5).map((p) => Number.parseInt(p, 10));
  return parts.every((p) => p >= 0 && p <= 255) ? parts : null;
}

/** Parse an IPv6 literal (compressed, with optional embedded IPv4 tail) into 8 16-bit groups. */
function parseIPv6(input: string): number[] | null {
  let s = input;
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  if (!/^[0-9a-fA-F:.]+$/.test(s) || !s.includes(":")) return null;

  // Convert an embedded IPv4 tail into two hex groups.
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIPv4(tail);
    if (!v4) return null;
    const [a, b, c, d] = v4 as [number, number, number, number];
    s = `${s.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const head = parseGroups(halves[0] ?? "");
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const rest = parseGroups(halves[1] ?? "");
  if (!rest) return null;
  const missing = 8 - head.length - rest.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...rest];
}

/**
 * Normalize a client IP into its rate-limiting bucket:
 * - IPv4 → `"a.b.c.d/32"`
 * - IPv6 → the first 64 bits as `"h:h:h:h::/64"` (lowercase hex, no leading zeros)
 * - IPv4-mapped IPv6 (`::ffff:1.2.3.4` or `::ffff:0102:0304`) → treated as IPv4
 * - null / empty / unparsable → `"unknown"` (a single shared bucket; Cloudflare always supplies the header).
 */
export function normalizeIpPrefix(ip: string | null | undefined): string {
  const raw = (ip ?? "").trim();
  if (raw === "") return "unknown";
  const v4 = parseIPv4(raw);
  if (v4) return `${v4.join(".")}/32`;
  const g = parseIPv6(raw);
  if (!g) return "unknown";
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return `${g6 >> 8}.${g6 & 255}.${g7 >> 8}.${g7 & 255}/32`;
  }
  return `${[g0, g1, g2, g3].map((x) => x.toString(16)).join(":")}::/64`;
}

// ---------------------------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------------------------

interface ParsedVersion {
  nums: [number, number, number];
  /** true when a pre-release / dev suffix is present (sorts BEFORE the same numeric release). */
  pre: boolean;
  preText: string;
  /** Post-release number (sorts AFTER the same numeric release); -1 when there is none. */
  post: number;
}

function parseVersion(v: string): ParsedVersion | null {
  // major[.minor[.patch]] then an optional suffix: "-rc.1", "rc1", "a1", ".dev3", ".post1", "+local" (build metadata ignored).
  const m =
    /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?([-._]?(?:a|b|c|rc|alpha|beta|pre|preview|dev)[0-9a-zA-Z.-]*|[-._]?post(\d*)(?:\.dev\d+)?)?(\+[0-9A-Za-z.-]+)?$/i.exec(
      v.trim(),
    );
  if (!m) return null;
  const nums: [number, number, number] = [
    Number.parseInt(m[1] ?? "0", 10),
    Number.parseInt(m[2] ?? "0", 10),
    Number.parseInt(m[3] ?? "0", 10),
  ];
  const post = m[5] === undefined ? -1 : Number(m[5]);
  const suffix = post < 0 ? (m[4] ?? "") : "";
  return { nums, pre: suffix !== "", preText: suffix.toLowerCase(), post };
}

/**
 * Compare two VizTracer/PEP 440-ish/semver version strings; returns -1, 0 or 1. Throws `RangeError` if unparsable.
 * Behavior: numeric `major.minor.patch` (missing parts = 0) compared first; a pre-release/dev suffix
 * (`2.0.0rc1`, `2.0.0-beta.2`, `2.0.0.dev5`) sorts BEFORE the same numeric release; two pre-releases of the same
 * numeric version compare lexically on the suffix; a post-release (`2.0.0.post1`) sorts AFTER the numeric release;
 * the `.dev` part of a post-release and `+build` metadata are ignored.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw new RangeError(`unparsable version: ${pa ? b : a}`);
  for (let i = 0; i < 3; i++) {
    const x = pa.nums[i] ?? 0;
    const y = pb.nums[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (pa.pre !== pb.pre) return pa.pre ? -1 : 1;
  if (pa.post !== pb.post) return pa.post < pb.post ? -1 : 1;
  if (pa.preText === pb.preText) return 0;
  return pa.preText < pb.preText ? -1 : 1;
}

export const MIN_SCRUB_VERSION = "2.0.0";

/** True iff `v` parses and is `>= 2.0.0`. Pre-releases of 2.0.0 (e.g. `2.0.0rc1`, `2.0.0.dev1`) are NOT supported. */
export function isScrubSupportedVersion(v: string | null | undefined): boolean {
  if (v === null || v === undefined) return false;
  try {
    return compareSemver(v, MIN_SCRUB_VERSION) >= 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Actor keys (daily-cap accounting; PLAN §13.1 `traces.actor_key`)
// ---------------------------------------------------------------------------------------------------------------

export const actorKeyForUser = (userId: string): string => `u:${userId}`;
export const actorKeyForIp = (ipPrefixHash: string): string => `ip:${ipPrefixHash}`;

/** Drizzle formats a failed query as `Failed query: <sql>\nparams: <every bound value>`; drop the values. */
const stripQueryParams = (text: string): string => text.replace(/\bparams:[\s\S]*$/, "params: [redacted]");

/**
 * An error (or message) as text that is safe to log. A database driver error (Drizzle's `DrizzleQueryError`) puts the
 * SQL and every bound parameter in its message, and parameters can be secrets (session tokens, device codes, token
 * hashes), so only its name and the underlying cause are kept, and the parameter list is cut from any other text.
 */
export function describeErrorForLog(err: unknown): string {
  if (typeof err === "string") return stripQueryParams(err);
  if (!(err instanceof Error)) return "non-error value";
  if ("query" in err && "params" in err) {
    const cause: unknown = err.cause;
    return `${err.name}: ${cause instanceof Error ? stripQueryParams(cause.message) : "query failed"}`;
  }
  return stripQueryParams(`${err.name}: ${err.message}`);
}

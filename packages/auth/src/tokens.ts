import { API_TOKEN_PREFIX, randomToken, sha256Hex } from "@vt/contracts";

// Personal Access Tokens for the VizTracer CLI (PLAN §14.5): `vt_pat_` + base64url(32 random bytes).
// Only the SHA-256 of the secret is stored; 256 bits of entropy make a slow KDF unnecessary.

const API_TOKEN_RE = /^vt_pat_[A-Za-z0-9_-]{43}$/;
const BEARER_RE = /^Bearer ([^\s,]+)$/i;

export interface GeneratedApiToken {
  /** Shown to the user exactly once. */
  secret: string;
  /** Lowercase hex SHA-256 of `secret` (what the database stores). */
  hash: string;
  /** Last 4 characters of `secret`, for display. */
  hint: string;
}

export async function generateApiToken(): Promise<GeneratedApiToken> {
  const secret = `${API_TOKEN_PREFIX}${randomToken(32)}`;
  return { secret, hash: await sha256Hex(secret), hint: secret.slice(-4) };
}

/**
 * The well-formed secret from an `Authorization` header value, or null. Only exactly `Bearer vt_pat_<43 chars>` is
 * accepted, so empty, duplicated (comma-joined), non-Bearer and wrong-length values never reach the database.
 */
export function parseApiTokenHeader(authorization: string): string | null {
  const secret = BEARER_RE.exec(authorization.trim())?.[1];
  return secret !== undefined && API_TOKEN_RE.test(secret) ? secret : null;
}

export function hashApiToken(secret: string): Promise<string> {
  return sha256Hex(secret);
}

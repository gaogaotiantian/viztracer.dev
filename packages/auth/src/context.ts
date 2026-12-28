import { normalizeIpPrefix, sha256Hex, type UserRepo, utcDay } from "@vt/contracts";
import type { AppEnv, AuthContext } from "@vt/contracts/env";
import { type Auth, createAuth, SESSION_COOKIE_NAME } from "./auth";

/** Strict `ADMIN_USER_IDS` parse: comma-separated, trimmed, exact-match ids. */
export function parseAdminIds(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
  );
}

export function isAdminId(raw: string | undefined, userId: string): boolean {
  return parseAdminIds(raw).has(userId);
}

export async function computeIpPrefixHash(ip: string | null, salt: string, nowMs: number): Promise<string> {
  return sha256Hex(`${normalizeIpPrefix(ip)}${salt}${utcDay(nowMs)}`);
}

/** True for a `Cookie` pair or a `Set-Cookie` value of the session cookie. */
export const isSessionCookie = (cookie: string): boolean => cookie.startsWith(`${SESSION_COOKIE_NAME}=`);

function hasSessionCookie(request: Request): boolean {
  const header = request.headers.get("Cookie");
  if (!header) return false;
  return header.split(";").some((p) => isSessionCookie(p.trim()));
}

export interface ResolveAuthInput {
  request: Request;
  env: AppEnv;
  users: UserRepo;
  now: () => number;
  /** Reuse an existing instance; otherwise one is created from `env`. */
  auth?: Auth;
}

export interface ResolvedAuth {
  auth: AuthContext;
  /** Set when Better Auth extended the session: send it, or the browser's cookie expires 30 days after sign-in. */
  renewedCookie: string | null;
}

/** Resolves the per-request `AuthContext`. Skips Better Auth entirely when no session cookie is present. */
export async function resolveAuthContext(input: ResolveAuthInput): Promise<ResolvedAuth> {
  const { request, env, users, now } = input;
  const nowMs = now();
  const ipPrefixHash = await computeIpPrefixHash(
    request.headers.get("CF-Connecting-IP"),
    env.IP_HASH_SALT,
    nowMs,
  );
  const anonymous: ResolvedAuth = {
    auth: { user: null, sessionId: null, ipPrefixHash, isAdmin: false },
    renewedCookie: null,
  };
  if (!hasSessionCookie(request)) return anonymous;

  const auth = input.auth ?? createAuth(env, { users, now });
  const { headers, response: session } = await auth.api.getSession({
    headers: request.headers,
    returnHeaders: true,
  });
  if (!session) return anonymous;

  const userId = session.user.id;
  await users.ensureProfile(userId, nowMs);
  const isAdmin = isAdminId(env.ADMIN_USER_IDS, userId);
  const found = await users.getProfileWithUsage(userId, { utcDay: utcDay(nowMs), isAdmin });
  if (!found) return anonymous;
  return {
    auth: { user: { ...found.user, isAdmin }, sessionId: session.session.id, ipPrefixHash, isAdmin },
    renewedCookie: headers.getSetCookie().find(isSessionCookie) ?? null,
  };
}

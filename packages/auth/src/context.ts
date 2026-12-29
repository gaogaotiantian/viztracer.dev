import {
  API_TOKEN_TOUCH_INTERVAL_MS,
  ApiError,
  type ApiTokenRepo,
  normalizeIpPrefix,
  sha256Hex,
  type UserRepo,
  utcDay,
} from "@vt/contracts";
import type { AppEnv, AuthContext } from "@vt/contracts/env";
import { type Auth, createAuth, SESSION_COOKIE_NAME } from "./auth";
import { hashApiToken, parseApiTokenHeader } from "./tokens";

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
  apiTokens: ApiTokenRepo;
  now: () => number;
  /** Reuse an existing instance; otherwise one is created from `env`. */
  auth?: Auth;
  /** Already-computed {@link computeIpPrefixHash} for this request (the middleware needs it before the lookup). */
  ipPrefixHash?: string;
}

export interface ResolvedAuth {
  auth: AuthContext;
  /** Set when Better Auth extended the session: send it, or the browser's cookie expires 30 days after sign-in. */
  renewedCookie: string | null;
}

const INVALID_TOKEN = "Invalid, expired or revoked access token";

/**
 * Personal Access Token path (PLAN §14.5). Any failure is a 401: a request that presents `Authorization` never falls
 * back to the session cookie or to anonymous. Token requests are never admin, even for an admin's own token.
 */
async function resolveTokenAuth(
  authorization: string,
  input: ResolveAuthInput,
  ipPrefixHash: string,
  nowMs: number,
): Promise<ResolvedAuth> {
  const secret = parseApiTokenHeader(authorization);
  if (secret === null) throw new ApiError("UNAUTHORIZED", INVALID_TOKEN);
  const token = await input.apiTokens.findActiveByHash(await hashApiToken(secret), nowMs);
  if (!token) throw new ApiError("UNAUTHORIZED", INVALID_TOKEN);
  const found = await input.users.getProfileWithUsage(token.userId, {
    utcDay: utcDay(nowMs),
    isAdmin: false,
    now: nowMs,
  });
  if (!found) throw new ApiError("UNAUTHORIZED", INVALID_TOKEN);
  if (found.user.status === "deleting") throw new ApiError("ACCOUNT_DELETING", "Account is being deleted");
  if (token.lastUsedAt === null || token.lastUsedAt <= nowMs - API_TOKEN_TOUCH_INTERVAL_MS) {
    await input.apiTokens.touchLastUsed(token.id, nowMs, API_TOKEN_TOUCH_INTERVAL_MS);
  }
  return {
    auth: {
      user: { ...found.user, isAdmin: false },
      sessionId: null,
      ipPrefixHash,
      isAdmin: false,
      token: { id: token.id, name: token.name, scopes: token.scopes, expiresAt: token.expiresAt },
    },
    // A token request never touches the browser session, so there is no cookie to renew.
    renewedCookie: null,
  };
}

/**
 * Resolves the per-request `AuthContext`. A request with an `Authorization` header is a token request (the cookie is
 * ignored; throws `ApiError` 401/409 if the token is not usable). Otherwise the session cookie decides, and Better
 * Auth is skipped entirely when no session cookie is present.
 */
export async function resolveAuthContext(input: ResolveAuthInput): Promise<ResolvedAuth> {
  const { request, env, users, now } = input;
  const nowMs = now();
  const ipPrefixHash =
    input.ipPrefixHash ??
    (await computeIpPrefixHash(request.headers.get("CF-Connecting-IP"), env.IP_HASH_SALT, nowMs));
  const authorization = request.headers.get("Authorization");
  if (authorization !== null) return resolveTokenAuth(authorization, input, ipPrefixHash, nowMs);

  const anonymous: ResolvedAuth = {
    auth: { user: null, sessionId: null, ipPrefixHash, isAdmin: false, token: null },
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
  const found = await users.getProfileWithUsage(userId, { utcDay: utcDay(nowMs), isAdmin, now: nowMs });
  if (!found) return anonymous;
  return {
    auth: {
      user: { ...found.user, isAdmin },
      sessionId: session.session.id,
      ipPrefixHash,
      isAdmin,
      token: null,
    },
    renewedCookie: headers.getSetCookie().find(isSessionCookie) ?? null,
  };
}

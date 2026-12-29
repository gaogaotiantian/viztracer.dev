import { describeErrorForLog, type UserRepo } from "@vt/contracts";
import type { AppEnv } from "@vt/contracts/env";
import { authSchema, createDb, createRepos } from "@vt/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { DEVICE_DISABLED_PATHS, devicePlugins } from "./device";

export const SESSION_COOKIE_NAME = "__Host-vt_session";
export const AUTH_BASE_PATH = "/api/auth";
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export interface CreateAuthOptions {
  /** Defaults to `createRepos(env.DB).users`. */
  users?: UserRepo;
  now?: () => number;
}

/** Columns that would hold provider credentials; they are never persisted (PLAN §13.1). */
const NULLED_ACCOUNT_FIELDS = {
  accessToken: null,
  refreshToken: null,
  idToken: null,
  accessTokenExpiresAt: null,
  refreshTokenExpiresAt: null,
  scope: null,
} as const;

/**
 * Better Auth instance for the API Worker. Cheap to construct; build one per request from `c.env`.
 *
 * Cookies: every Better Auth cookie is `__Host-` prefixed with explicit `Secure; HttpOnly; SameSite=Lax; Path=/`
 * and no `Domain`. The session cookie is exactly `__Host-vt_session`. Better Auth's automatic `__Secure-` prefix is
 * disabled (`useSecureCookies: false`) because it would be prepended to our name; `Secure` is forced via attributes.
 */
export function createAuth(env: AppEnv, opts: CreateAuthOptions = {}) {
  const users = opts.users ?? createRepos(env.DB).users;
  const now = opts.now ?? Date.now;
  return betterAuth({
    appName: "viztracer.dev",
    baseURL: env.APP_ORIGIN,
    basePath: AUTH_BASE_PATH,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: [env.APP_ORIGIN],
    telemetry: { enabled: false },
    // Better Auth logs the raw exception when a query fails, and a Drizzle error carries its bound parameters (for a
    // session lookup, the session token). Log errors through the same sanitiser as the API's own handler.
    logger: {
      // Better Auth passes an exception either as an argument or as the "message" itself; sanitise both. Other
      // values (plain context objects) are kept as they are.
      log: (level, message: unknown, ...args) => {
        const safe = (value: unknown) =>
          typeof value === "string" || value instanceof Error ? describeErrorForLog(value) : value;
        console[level](`[better-auth] ${String(safe(message))}`, ...args.map(safe));
      },
    },
    // OAuth failures without a usable state (and /api/auth/error itself) go to the app, which shows a fixed message;
    // Better Auth's own page prints `error_description` from the URL.
    onAPIError: { errorURL: `${env.APP_ORIGIN}/dashboard` },
    database: drizzleAdapter(createDb(env.DB), { provider: "sqlite", usePlural: true, schema: authSchema }),
    emailAndPassword: { enabled: false },
    // CLI browser login (PLAN §14.6). The plugin's own HTTP endpoints stay off; see ./device.
    plugins: devicePlugins(),
    disabledPaths: [...DEVICE_DISABLED_PATHS],
    socialProviders: {
      github: {
        enabled: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
      },
      google: {
        enabled: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
      },
      microsoft: {
        enabled: Boolean(env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET),
        clientId: env.MICROSOFT_CLIENT_ID,
        clientSecret: env.MICROSOFT_CLIENT_SECRET,
        tenantId: "common",
      },
    },
    account: {
      // Social sign-in only; no token storage in cookies either.
      storeAccountCookie: false,
      // "Connect GitHub" in Settings (PLAN §14.7): the GitHub address often differs from the sign-in address. This only
      // affects the explicit link flow, where the signed-in user proves control of the GitHub account; signing in
      // still links identities only when the verified email matches. The API restricts linking to GitHub.
      accountLinking: { allowDifferentEmails: true },
    },
    session: {
      expiresIn: SESSION_MAX_AGE_SECONDS,
      cookieCache: { enabled: false },
    },
    advanced: {
      useSecureCookies: false,
      cookiePrefix: "__Host-vt",
      crossSubDomainCookies: { enabled: false },
      defaultCookieAttributes: { secure: true, httpOnly: true, sameSite: "lax", path: "/" },
      cookies: {
        session_token: {
          name: SESSION_COOKIE_NAME,
          attributes: { secure: true, httpOnly: true, sameSite: "lax", path: "/" },
        },
      },
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await users.ensureProfile(user.id, now());
          },
        },
      },
      account: {
        create: { before: async (account) => ({ data: { ...account, ...NULLED_ACCOUNT_FIELDS } }) },
        update: { before: async (account) => ({ data: { ...account, ...NULLED_ACCOUNT_FIELDS } }) },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

// Worker-only types. Import via "@vt/contracts/env" so browser code never pulls in @cloudflare/workers-types.
//
// Route modules are Hono sub-apps typed as:
//   const app = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();
// Middleware sets `c.set("requestId" | "auth" | "services", …)`; handlers read `c.var.services.traces` etc.
import type {
  ApiTokenRepo,
  AuthTokenInfo,
  Clock,
  DeviceCodeRepo,
  EntitlementRepo,
  GuardrailService,
  ModerationRepo,
  ObservabilitySink,
  TicketService,
  TraceRepo,
  TurnstileVerifier,
  UserProfile,
  UserRepo,
} from "./index";

export interface AppEnv {
  DB: D1Database;
  TRACE_BUCKET: R2Bucket;
  ASSETS: Fetcher;
  ANALYTICS: AnalyticsEngineDataset;
  RL_API: RateLimit; // 60s window
  RL_UPLOAD: RateLimit; // 60s window
  APP_ORIGIN: string; // e.g. "https://<domain>"
  VIEWER_ORIGIN: string; // e.g. "https://viewer.<domain>"
  BETTER_AUTH_SECRET: string;
  TICKET_HMAC_KEYS: string; // "k1:<secret1>[,k0:<secret0>]"
  IP_HASH_SALT: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  MICROSOFT_CLIENT_ID: string;
  MICROSOFT_CLIENT_SECRET: string;
  TURNSTILE_SECRET_KEY: string;
  ADMIN_USER_IDS: string; // comma-separated immutable users.id allowlist
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_API_TOKEN?: string;
  GUARDRAIL_MAX_STORAGE_GB: string;
  GUARDRAIL_MAX_DAILY_UPLOADS: string;
  ALERT_WEBHOOK_URL?: string;
  /** Maintainer token that can read its GitHub Sponsors, private ones included. Unset = Sponsors source off. */
  GITHUB_SPONSORS_TOKEN?: string;
  /** The maintainer's numeric GitHub ID; a sync whose `viewer` is anyone else is rejected. */
  GITHUB_SPONSORS_MAINTAINER_ID?: string;
  /** Secret of the webhook on the maintainer's Sponsors dashboard. Unset = the webhook route answers 404. */
  GITHUB_SPONSORS_WEBHOOK_SECRET?: string;
}

export interface ViewerEnv {
  TRACE_BUCKET: R2Bucket;
  ASSETS: Fetcher;
  ANALYTICS: AnalyticsEngineDataset;
  APP_ORIGIN: string;
  VIEWER_ORIGIN: string;
  TICKET_HMAC_KEYS: string;
}

export interface AuthContext {
  user: UserProfile | null;
  sessionId: string | null;
  ipPrefixHash: string; // SHA-256(normalized IPv6 /64 or IPv4 /32 + IP_HASH_SALT + utcDay)
  /**
   * `user !== null && ADMIN_USER_IDS.includes(user.id)`; always false for anonymous AND for token-authenticated
   * requests. Same value as `user.isAdmin`.
   */
  isAdmin: boolean;
  /** Non-null iff the request was authenticated by a Personal Access Token (then `sessionId` is null). PLAN §14.5. */
  token: AuthTokenInfo | null;
}

/** Everything routes need, injected once per request by the app factory (S1.5 / S2 wiring; tests pass fakes). */
export interface AppServices {
  traces: TraceRepo;
  users: UserRepo;
  moderation: ModerationRepo;
  apiTokens: ApiTokenRepo;
  deviceCodes: DeviceCodeRepo;
  entitlements: EntitlementRepo;
  tickets: TicketService;
  obs: ObservabilitySink;
  turnstile: TurnstileVerifier;
  guardrail: GuardrailService;
  now: Clock;
}

/** Hono `Variables` shared by every route/middleware. */
export interface AppVariables {
  requestId: string;
  auth: AuthContext;
  services: AppServices;
}

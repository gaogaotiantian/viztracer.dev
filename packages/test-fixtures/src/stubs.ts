// Test doubles for the DI services in @vt/contracts, plus builders for AuthContext and user DTOs.
import type {
  AnalyticsEvent,
  ApiTokenScope,
  Clock,
  ObservabilitySink,
  TurnstileVerifier,
  UserProfile,
} from "@vt/contracts";
import type { AuthContext } from "@vt/contracts/env";

export interface RecordingSink extends ObservabilitySink {
  readonly events: AnalyticsEvent[];
  readonly logs: {
    level: "info" | "warn" | "error";
    msg: string;
    fields: Record<string, unknown> | undefined;
  }[];
}

export function createRecordingSink(): RecordingSink {
  const events: AnalyticsEvent[] = [];
  const logs: RecordingSink["logs"] = [];
  return {
    events,
    logs,
    track: (e) => {
      events.push(e);
    },
    log: (level, msg, fields) => {
      logs.push({ level, msg, fields });
    },
  };
}

export interface FakeTurnstile extends TurnstileVerifier {
  readonly calls: { token: string; remoteIp: string | null }[];
}

/** Verifier that always answers `result`; records every call. */
export function createTurnstile(result: boolean): FakeTurnstile {
  const calls: FakeTurnstile["calls"] = [];
  return {
    calls,
    verify: async (token, remoteIp) => {
      calls.push({ token, remoteIp });
      return result;
    },
  };
}
export const alwaysTrueTurnstile = (): FakeTurnstile => createTurnstile(true);
export const alwaysFalseTurnstile = (): FakeTurnstile => createTurnstile(false);

/** Fixed clock (default 2026-12-22T00:00:00Z); `set`/`advance` mutate it. */
export const FIXED_NOW = Date.UTC(2026, 11, 22, 0, 0, 0);
export interface TestClock extends Clock {
  set(ms: number): void;
  advance(ms: number): void;
}
export function fixedClock(start: number = FIXED_NOW): TestClock {
  let now = start;
  const clock = (() => now) as TestClock;
  clock.set = (ms) => {
    now = ms;
  };
  clock.advance = (ms) => {
    now += ms;
  };
  return clock;
}

export function makeUserProfile(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id: "usr_test",
    name: "Test User",
    email: "test@example.test",
    image: null,
    isAdmin: false,
    status: "active",
    tier: "free",
    tierSource: null,
    tierVerifiedAt: null,
    githubLinked: false,
    ...overrides,
  };
}

const FAKE_IP_HASH = "0".repeat(64);

export function anonymousAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    user: null,
    sessionId: null,
    ipPrefixHash: FAKE_IP_HASH,
    isAdmin: false,
    token: null,
    ...overrides,
  };
}

export function userAuth(user: Partial<UserProfile> = {}, overrides: Partial<AuthContext> = {}): AuthContext {
  const profile = makeUserProfile(user);
  return {
    user: profile,
    sessionId: `ses_${profile.id}`,
    ipPrefixHash: FAKE_IP_HASH,
    isAdmin: profile.isAdmin,
    token: null,
    ...overrides,
  };
}

/** A request authenticated by a Personal Access Token: never admin, no session (PLAN §14.5). */
export function tokenAuth(
  scopes: ApiTokenScope[] = ["traces:read", "traces:write"],
  user: Partial<UserProfile> = {},
): AuthContext {
  const profile = makeUserProfile({ ...user, isAdmin: false });
  return {
    user: profile,
    sessionId: null,
    ipPrefixHash: FAKE_IP_HASH,
    isAdmin: false,
    token: {
      id: "tok_01JFAKE0000000000000000000",
      name: "test token",
      scopes,
      expiresAt: FIXED_NOW + 86_400_000,
    },
  };
}

export function adminAuth(user: Partial<UserProfile> = {}): AuthContext {
  return userAuth({ id: "usr_admin", email: "admin@example.test", name: "Admin", ...user, isAdmin: true });
}

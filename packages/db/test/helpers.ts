import { env } from "cloudflare:workers";
import {
  actorKeyForIp,
  actorKeyForUser,
  newId,
  type ReserveAnonymousInput,
  type ReserveRegisteredInput,
  r2KeyFor,
  TIER_LIMITS,
  type TierLimits,
  utcDay,
} from "@vt/contracts";
import { FIXED_NOW } from "@vt/test-fixtures";
import { createRepos } from "../src/index";

export const db = env.DB;
export const repos = createRepos(db);
export const NOW = FIXED_NOW;
export const DAY = utcDay(NOW);

let n = 0;
const sha = () => `${(++n).toString(16).padStart(64, "0")}`;

export function registeredInput(
  ownerId: string,
  over: Partial<ReserveRegisteredInput> = {},
): ReserveRegisteredInput {
  const id = over.id ?? newId("tr", NOW + n);
  return {
    id,
    r2Key: r2KeyFor("traces", id),
    actorKey: actorKeyForUser(ownerId),
    title: "t",
    description: "",
    tags: [],
    visibility: "private",
    hasSourceCode: false,
    isScrubbed: false,
    summary: {},
    compressedBytes: 1000,
    sha256: sha(),
    expiresAt: NOW + 30 * 86_400_000,
    utcDay: DAY,
    now: NOW,
    limits: TIER_LIMITS.free,
    ownerId,
    expectedTier: "free",
    ...over,
  };
}

export function anonymousInput(ip: string, over: Partial<ReserveAnonymousInput> = {}): ReserveAnonymousInput {
  const id = over.id ?? newId("tr", NOW + n);
  return {
    id,
    r2Key: r2KeyFor("anon", id),
    actorKey: actorKeyForIp(ip),
    title: "anon",
    description: "",
    tags: [],
    visibility: "unlisted_link",
    hasSourceCode: false,
    isScrubbed: true,
    summary: {},
    compressedBytes: 500,
    sha256: sha(),
    expiresAt: NOW + 7 * 86_400_000,
    utcDay: DAY,
    now: NOW,
    limits: TIER_LIMITS.anonymous,
    anonDeleteHash: "deadbeef",
    ...over,
  };
}

export const withLimits = (over: Partial<TierLimits>): TierLimits => ({ ...TIER_LIMITS.free, ...over });

export async function count(sql: string, ...params: unknown[]): Promise<number> {
  const r = await db
    .prepare(sql)
    .bind(...params)
    .first<{ c: number }>();
  return r?.c ?? 0;
}

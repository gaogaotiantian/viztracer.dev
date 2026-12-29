import type {
  ApiTokenRepo,
  DeviceCodeRepo,
  EntitlementRepo,
  ModerationRepo,
  TraceRepo,
  UserRepo,
} from "@vt/contracts";
import { createApiTokenRepo } from "./api-tokens";
import { createDeviceCodeRepo } from "./device-codes";
import { createEntitlementRepo } from "./entitlements";
import { createModerationRepo } from "./moderation";
import type { RepoOptions } from "./shared";
import { createTraceRepo } from "./traces";
import { createUserRepo } from "./users";

export interface Repos {
  traces: TraceRepo;
  users: UserRepo;
  moderation: ModerationRepo;
  apiTokens: ApiTokenRepo;
  deviceCodes: DeviceCodeRepo;
  entitlements: EntitlementRepo;
}

/**
 * Build all repositories over a D1 binding. Foreign keys are enforced by D1 by default. Row → DTO mapping:
 * repos return `TraceRecord`s; routes convert with `toTraceItem(rec, env.APP_ORIGIN)` / `toPublicTraceMeta(rec)`.
 */
export function createRepos(db: D1Database, opts: RepoOptions = {}): Repos {
  return {
    traces: createTraceRepo(db, opts),
    users: createUserRepo(db),
    moderation: createModerationRepo(db, opts),
    apiTokens: createApiTokenRepo(db),
    deviceCodes: createDeviceCodeRepo(db),
    entitlements: createEntitlementRepo(db, opts),
  };
}

export type { RepoOptions } from "./shared";

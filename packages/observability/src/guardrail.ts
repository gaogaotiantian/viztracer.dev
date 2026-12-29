import {
  type Clock,
  GuardrailModeSchema,
  type GuardrailService,
  type GuardrailStatus,
  type GuardrailUpdateRequest,
  type ModerationRepo,
  SYSTEM_CONFIG_KEYS,
  type TraceRepo,
  utcDay,
} from "@vt/contracts";

const GIB = 1024 ** 3;
const DEFAULT_MAX_STORAGE_GB = 100;
const DEFAULT_MAX_DAILY_UPLOADS = 2000;

export interface GuardrailEnv {
  GUARDRAIL_MAX_STORAGE_GB: string | undefined;
  GUARDRAIL_MAX_DAILY_UPLOADS: string | undefined;
}

export interface GuardrailDeps {
  traces: Pick<TraceRepo, "getGlobalUsage">;
  moderation: Pick<ModerationRepo, "getSystemConfig" | "setSystemConfig">;
  env: GuardrailEnv;
  now: Clock;
}

interface StoredConfig {
  mode: GuardrailStatus["mode"];
  maxStorageGb?: number;
  maxDailyUploads?: number;
}

function positive(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function parseEnvNumber(s: string | undefined, fallback: number): number {
  return positive(Number(s)) ?? fallback;
}

/** Defensively parse the stored `system_config['guardrail']` JSON; anything malformed degrades to `auto` + env. */
function parseStored(value: unknown): StoredConfig {
  if (value === null || typeof value !== "object") return { mode: "auto" };
  const v = value as Record<string, unknown>;
  const mode = GuardrailModeSchema.safeParse(v.mode);
  const cfg: StoredConfig = { mode: mode.success ? mode.data : "auto" };
  const gb = positive(v.maxStorageGb);
  const uploads = positive(v.maxDailyUploads);
  if (gb !== undefined) cfg.maxStorageGb = gb;
  if (uploads !== undefined) cfg.maxDailyUploads = Math.floor(uploads);
  return cfg;
}

/**
 * Upload Cost Guardrail (PLAN §6). `system_config['guardrail']` = `{ mode, maxStorageGb?, maxDailyUploads? }` overrides
 * the env defaults. `auto` trips when unpaid storage >= maxStorageGb GiB or today's unpaid uploads >= maxDailyUploads;
 * `force_on` / `force_off` override. This is a pre-check, not an atomic limit; incoming and concurrent uploads can
 * overshoot it. Usage is only queried in `auto` mode (or for `getStatus`).
 */
export function createGuardrailService(deps: GuardrailDeps): GuardrailService {
  async function load(): Promise<Required<StoredConfig>> {
    const entry = await deps.moderation.getSystemConfig(SYSTEM_CONFIG_KEYS.guardrail);
    const stored = parseStored(entry?.value);
    return {
      mode: stored.mode,
      maxStorageGb:
        stored.maxStorageGb ?? parseEnvNumber(deps.env.GUARDRAIL_MAX_STORAGE_GB, DEFAULT_MAX_STORAGE_GB),
      maxDailyUploads: Math.floor(
        stored.maxDailyUploads ??
          parseEnvNumber(deps.env.GUARDRAIL_MAX_DAILY_UPLOADS, DEFAULT_MAX_DAILY_UPLOADS),
      ),
    };
  }

  async function status(cfg: Required<StoredConfig>): Promise<GuardrailStatus> {
    const usage = await deps.traces.getGlobalUsage(utcDay(deps.now()));
    const overLimit =
      usage.storageBytes >= cfg.maxStorageGb * GIB || usage.dailyUploads >= cfg.maxDailyUploads;
    return {
      mode: cfg.mode,
      tripped: cfg.mode === "force_on" ? true : cfg.mode === "force_off" ? false : overLimit,
      maxStorageGb: cfg.maxStorageGb,
      maxDailyUploads: cfg.maxDailyUploads,
      storageBytes: usage.storageBytes,
      dailyUploads: usage.dailyUploads,
      paidStorageBytes: usage.paidStorageBytes,
    };
  }

  return {
    async isUploadBlocked(opts = {}) {
      const cfg = await load();
      if (cfg.mode === "force_on") return true;
      // The thresholds count unpaid usage only, so they never block a paid upload (PLAN §14.7).
      if (cfg.mode === "force_off" || opts.paid) return false;
      return (await status(cfg)).tripped;
    },
    async getStatus() {
      return status(await load());
    },
    async update(input: GuardrailUpdateRequest) {
      const current = await load();
      const next: Required<StoredConfig> = {
        mode: input.mode,
        maxStorageGb: input.maxStorageGb ?? current.maxStorageGb,
        maxDailyUploads: input.maxDailyUploads ?? current.maxDailyUploads,
      };
      await deps.moderation.setSystemConfig(SYSTEM_CONFIG_KEYS.guardrail, next, deps.now());
      return status(next);
    },
  };
}

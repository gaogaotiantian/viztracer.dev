// D1 seed helpers: raw SQL against the real migrated schema (works inside vitest-pool-workers and in Node mocks).

export interface SeedUserInput {
  id?: string;
  email?: string;
  name?: string;
  status?: "active" | "suspended" | "deleting";
  quotaUsedBytes?: number;
  quotaTraceCount?: number;
  createdAt?: number;
  /** false → insert only the Better Auth `users` row (no `user_profiles`). Default true. */
  withProfile?: boolean;
}

/** Default `createdAt` of seeded traces: one minute before `FIXED_NOW` (2026-12-22T00:00:00Z). */
export const SEED_CREATED_AT = Date.UTC(2026, 11, 22) - 60_000;

let seq = 0;
const next = (): number => ++seq;

/** Insert a `users` row (+ `user_profiles`). Returns the user id. */
export async function seedUser(db: D1Database, input: SeedUserInput = {}): Promise<string> {
  const n = next();
  const id = input.id ?? `usr_${String(n).padStart(6, "0")}`;
  const createdAt = input.createdAt ?? SEED_CREATED_AT - 86_400_000 * 40;
  await db.batch([
    db
      .prepare(
        "INSERT INTO users (id, name, email, email_verified, image, created_at, updated_at) VALUES (?1, ?2, ?3, 1, NULL, ?4, ?4)",
      )
      .bind(id, input.name ?? `User ${n}`, input.email ?? `${id}@example.test`, createdAt),
    ...(input.withProfile === false
      ? []
      : [
          db
            .prepare(
              "INSERT INTO user_profiles (user_id, status, tier, quota_used_bytes, quota_trace_count, updated_at) VALUES (?1, ?2, 'free', ?3, ?4, ?5)",
            )
            .bind(
              id,
              input.status ?? "active",
              input.quotaUsedBytes ?? 0,
              input.quotaTraceCount ?? 0,
              createdAt,
            ),
        ]),
  ]);
  return id;
}

export interface SeedTraceInput {
  id?: string;
  /** null → anonymous / orphaned. Default null. */
  ownerId?: string | null;
  actorKey?: string;
  state?: "pending" | "active" | "quarantined" | "deleted";
  r2Key?: string;
  title?: string;
  description?: string;
  tags?: string[];
  visibility?: "private" | "unlisted_link";
  shareToken?: string | null;
  anonDeleteHash?: string | null;
  compressedBytes?: number;
  sha256?: string;
  hasSourceCode?: boolean;
  isScrubbed?: boolean;
  summary?: Record<string, unknown>;
  expiresAt?: number;
  quarantinedAt?: number | null;
  quarantineReason?: string | null;
  deletedAt?: number | null;
  r2PurgedAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}

const HEX = "0123456789abcdef";
function fakeSha(n: number): string {
  let s = "";
  for (let i = 0; i < 64; i++) s += HEX.charAt((n * 7 + i * 13 + (i >> 2)) % 16);
  return s;
}

/**
 * Insert a trace row directly in any state (does NOT touch quota counters or daily counters — adjust via
 * `seedUser({ quotaUsedBytes })` or SQL). Returns the row id. The id has the `tr_<26 alnum>` shape.
 */
export async function seedTrace(db: D1Database, input: SeedTraceInput = {}): Promise<string> {
  const n = next();
  const id = input.id ?? `tr_${String(n).padStart(6, "0")}ABCDEFGHJKMNPQRST`.slice(0, 29);
  const state = input.state ?? "active";
  const folder = state === "quarantined" ? "quarantine" : input.ownerId ? "traces" : "anon";
  const createdAt = input.createdAt ?? SEED_CREATED_AT;
  const visibility = input.visibility ?? (input.ownerId ? "private" : "unlisted_link");
  await db
    .prepare(
      `INSERT INTO traces (id, owner_id, actor_key, r2_key, state, title, description, tags_json, visibility, share_token,
         anon_delete_hash, compressed_bytes, sha256, has_source_code, is_scrubbed, summary_json, expires_at,
         quarantined_at, quarantine_reason, deleted_at, r2_purged_at, created_at, updated_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23)`,
    )
    .bind(
      id,
      input.ownerId ?? null,
      input.actorKey ?? (input.ownerId ? `u:${input.ownerId}` : `ip:seed${n}`),
      input.r2Key ?? `${folder}/${id}.json.gz`,
      state,
      input.title ?? `Trace ${n}`,
      input.description ?? "",
      JSON.stringify(input.tags ?? []),
      visibility,
      input.shareToken === undefined
        ? state === "active" && visibility === "unlisted_link"
          ? `tok${String(n).padStart(19, "0")}`
          : null
        : input.shareToken,
      input.anonDeleteHash ?? null,
      input.compressedBytes ?? 1000,
      input.sha256 ?? fakeSha(n),
      input.hasSourceCode ? 1 : 0,
      input.isScrubbed ? 1 : 0,
      JSON.stringify(input.summary ?? {}),
      input.expiresAt ?? createdAt + 30 * 86_400_000,
      input.quarantinedAt ?? (state === "quarantined" ? createdAt : null),
      input.quarantineReason ?? (state === "quarantined" ? "seeded" : null),
      input.deletedAt ?? (state === "deleted" ? createdAt : null),
      input.r2PurgedAt ?? null,
      createdAt,
      input.updatedAt ?? createdAt,
    )
    .run();
  return id;
}

export async function seedDailyCounter(
  db: D1Database,
  actorKey: string,
  utcDay: string,
  count: number,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO daily_upload_counters (actor_key, utc_day, count) VALUES (?1, ?2, ?3) ON CONFLICT (actor_key, utc_day) DO UPDATE SET count = ?3",
    )
    .bind(actorKey, utcDay, count)
    .run();
}

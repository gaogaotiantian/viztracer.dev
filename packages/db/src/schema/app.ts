import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { users } from "./auth";

// App-owned tables (PLAN §13.1). All timestamps are epoch milliseconds (INTEGER).

export const userProfiles = sqliteTable(
  "user_profiles",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["active", "suspended", "deleting"] })
      .notNull()
      .default("active"),
    tier: text("tier", { enum: ["free"] })
      .notNull()
      .default("free"),
    quotaUsedBytes: integer("quota_used_bytes").notNull().default(0),
    quotaTraceCount: integer("quota_trace_count").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    check("user_profiles_status_check", sql`${t.status} IN ('active', 'suspended', 'deleting')`),
    check("user_profiles_tier_check", sql`${t.tier} IN ('free')`),
    check("user_profiles_quota_used_bytes_check", sql`${t.quotaUsedBytes} >= 0`),
    check("user_profiles_quota_trace_count_check", sql`${t.quotaTraceCount} >= 0`),
  ],
);

export const traces = sqliteTable(
  "traces",
  {
    id: text("id").primaryKey(), // tr_<ulid>
    ownerId: text("owner_id").references(() => users.id, { onDelete: "restrict" }), // NULL for anon or after account delete
    actorKey: text("actor_key").notNull(), // 'u:<user_id>' | 'ip:<ip_prefix_hash>'
    r2Key: text("r2_key").notNull().unique(), // 'anon/…' | 'traces/…' | 'quarantine/…'
    state: text("state", { enum: ["pending", "active", "quarantined", "deleted"] }).notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    tagsJson: text("tags_json").notNull().default("[]"),
    visibility: text("visibility", { enum: ["private", "unlisted_link"] }).notNull(),
    shareToken: text("share_token").unique(), // 128-bit base64url; NULL unless active + unlisted_link
    anonDeleteHash: text("anon_delete_hash"),
    compressedBytes: integer("compressed_bytes").notNull(),
    sha256: text("sha256").notNull(),
    hasSourceCode: integer("has_source_code").notNull().default(0),
    isScrubbed: integer("is_scrubbed").notNull().default(0),
    summaryJson: text("summary_json").notNull().default("{}"),
    expiresAt: integer("expires_at").notNull(),
    quarantinedAt: integer("quarantined_at"),
    quarantineReason: text("quarantine_reason"),
    deletedAt: integer("deleted_at"),
    r2PurgedAt: integer("r2_purged_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    check("traces_state_check", sql`${t.state} IN ('pending', 'active', 'quarantined', 'deleted')`),
    check("traces_visibility_check", sql`${t.visibility} IN ('private', 'unlisted_link')`),
    check("traces_compressed_bytes_check", sql`${t.compressedBytes} > 0`),
    index("idx_traces_owner_active")
      .on(t.ownerId, t.visibility, sql`${t.createdAt} DESC`)
      .where(sql`${t.state} = 'active'`),
    index("idx_traces_owner_quota").on(t.ownerId, t.state).where(sql`${t.state} IN ('pending', 'active')`),
    index("idx_traces_actor_pending").on(t.actorKey).where(sql`${t.state} = 'pending'`),
    index("idx_traces_pending_stale").on(t.createdAt).where(sql`${t.state} = 'pending'`),
    index("idx_traces_expires_active").on(t.expiresAt).where(sql`${t.state} = 'active'`),
    index("idx_traces_pending_purge")
      .on(t.deletedAt)
      .where(sql`${t.state} = 'deleted' AND ${t.r2PurgedAt} IS NULL`),
    index("idx_traces_purged_old")
      .on(t.r2PurgedAt)
      .where(sql`${t.state} = 'deleted' AND ${t.r2PurgedAt} IS NOT NULL`),
    index("idx_traces_sha256").on(t.sha256),
  ],
);

export const dailyUploadCounters = sqliteTable(
  "daily_upload_counters",
  {
    actorKey: text("actor_key").notNull(),
    utcDay: text("utc_day").notNull(), // 'YYYY-MM-DD'
    count: integer("count").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.actorKey, t.utcDay] })],
);

export const hourlyReportCounters = sqliteTable(
  "hourly_report_counters",
  {
    ipPrefixHash: text("ip_prefix_hash").notNull(),
    utcHour: text("utc_hour").notNull(), // 'YYYY-MM-DDTHH'
    count: integer("count").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.ipPrefixHash, t.utcHour] })],
);

export const blockedHashes = sqliteTable("blocked_hashes", {
  sha256: text("sha256").primaryKey(),
  reason: text("reason").notNull(),
  reportedTraceId: text("reported_trace_id"),
  blockedBy: text("blocked_by").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const abuseReports = sqliteTable(
  "abuse_reports",
  {
    id: text("id").primaryKey(), // rep_<ulid>
    traceId: text("trace_id").notNull(), // intentionally NO FK (preserves moderation history)
    reporterIpHash: text("reporter_ip_hash").notNull(),
    reason: text("reason", {
      enum: ["malware", "illegal", "doxxing", "copyright", "spam", "other"],
    }).notNull(),
    details: text("details").notNull().default(""),
    status: text("status", { enum: ["open", "dismissed", "quarantined", "taken_down"] })
      .notNull()
      .default("open"),
    resolvedBy: text("resolved_by"),
    createdAt: integer("created_at").notNull(),
    resolvedAt: integer("resolved_at"),
  },
  (t) => [
    check(
      "abuse_reports_reason_check",
      sql`${t.reason} IN ('malware', 'illegal', 'doxxing', 'copyright', 'spam', 'other')`,
    ),
    check(
      "abuse_reports_status_check",
      sql`${t.status} IN ('open', 'dismissed', 'quarantined', 'taken_down')`,
    ),
    index("idx_abuse_reports_status").on(t.status, sql`${t.createdAt} DESC`),
  ],
);

export const moderationAuditLog = sqliteTable(
  "moderation_audit_log",
  {
    id: text("id").primaryKey(), // aud_<ulid>
    adminId: text("admin_id").notNull(),
    action: text("action", {
      enum: [
        "quarantine",
        "restore",
        "takedown",
        "dismiss_report",
        "suspend_user",
        "unsuspend_user",
        "guardrail_update",
      ],
    }).notNull(),
    targetId: text("target_id").notNull(),
    reason: text("reason").notNull().default(""),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    check(
      "moderation_audit_log_action_check",
      sql`${t.action} IN ('quarantine', 'restore', 'takedown', 'dismiss_report', 'suspend_user', 'unsuspend_user', 'guardrail_update')`,
    ),
    index("idx_mod_audit_created").on(sql`${t.createdAt} DESC`),
  ],
);

// Personal Access Tokens for the CLI (PLAN §14.5). Revoking a token deletes its row; the secret is never stored.
export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: text("id").primaryKey(), // tok_<ulid>
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(), // SHA-256 hex of the full `vt_pat_…` secret
    tokenHint: text("token_hint").notNull(), // last 4 characters, display only
    scopesJson: text("scopes_json").notNull(),
    expiresAt: integer("expires_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("idx_api_tokens_user").on(t.userId, sql`${t.createdAt} DESC`)],
);

export const systemConfig = sqliteTable("system_config", {
  key: text("key").primaryKey(),
  valueJson: text("value_json").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

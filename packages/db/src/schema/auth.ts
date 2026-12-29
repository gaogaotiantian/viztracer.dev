import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// Better Auth 1.7.30 core tables. TS keys are Better Auth's camelCase field names (what the drizzle adapter
// looks up); SQL columns are snake_case. Date columns use `timestamp_ms` so storage is epoch milliseconds.
// Wire into Better Auth with: drizzleAdapter(db, { provider: "sqlite", usePlural: true, schema: authSchema })
// where `authSchema = { users, sessions, accounts, verifications, deviceCodes }` (exported as `authSchema` below).

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("idx_sessions_user_id").on(t.userId)],
);

export const accounts = sqliteTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(), // 'github' | 'google' | 'microsoft'
    accountId: text("account_id").notNull(),
    accessToken: text("access_token"), // nullable; nulled by M1 databaseHooks
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    // Better Auth core columns the plan's §13.1 sketch omitted (deviation: kept for adapter compatibility):
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    password: text("password"), // unused (no credential provider) but part of Better Auth's core schema
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("accounts_provider_id_account_id_unique").on(t.providerId, t.accountId),
    index("idx_accounts_user_id").on(t.userId),
  ],
);

export const verifications = sqliteTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  // Better Auth marks `identifier` as indexed (deviation: index not in the plan's sketch).
  (t) => [index("idx_verifications_identifier").on(t.identifier)],
);

/** Pass as `schema` to Better Auth's `drizzleAdapter` (keys match `usePlural: true`). */
// Better Auth `deviceAuthorization` plugin (PLAN §14.6): one row per `vizcloud auth login` attempt. Codes are
// short-lived (10 minutes) and single-use; rows are deleted on redemption, on a poll after expiry/denial, by the cron
// job, and with the user.
export const deviceCodes = sqliteTable(
  "device_codes",
  {
    id: text("id").primaryKey(),
    deviceCode: text("device_code").notNull(),
    userCode: text("user_code").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    status: text("status").notNull(),
    lastPolledAt: integer("last_polled_at", { mode: "timestamp_ms" }),
    pollingInterval: integer("polling_interval"),
    clientId: text("client_id"),
    scope: text("scope"),
  },
  (t) => [
    uniqueIndex("device_codes_device_code_unique").on(t.deviceCode),
    uniqueIndex("device_codes_user_code_unique").on(t.userCode),
    index("idx_device_codes_expires_at").on(t.expiresAt),
  ],
);

export const authSchema = { users, sessions, accounts, verifications, deviceCodes };

import { seedTrace, seedUser } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { db } from "./helpers";

describe("migrated schema matches PLAN §13.1", () => {
  it("has every table and the partial indexes with their WHERE clauses", async () => {
    const tables = (
      await db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%' AND name != 'd1_migrations'",
        )
        .all<{ name: string }>()
    ).results.map((r) => r.name);
    expect(tables.sort()).toEqual(
      [
        "abuse_reports",
        "accounts",
        "api_tokens",
        "blocked_hashes",
        "daily_upload_counters",
        "device_codes",
        "hourly_report_counters",
        "moderation_audit_log",
        "sessions",
        "system_config",
        "traces",
        "user_profiles",
        "users",
        "verifications",
      ].sort(),
    );
    const idx = Object.fromEntries(
      (
        await db
          .prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
          .all<{ name: string; sql: string }>()
      ).results.map((r) => [r.name, r.sql]),
    );
    for (const name of [
      "idx_traces_owner_active",
      "idx_traces_owner_quota",
      "idx_traces_actor_pending",
      "idx_traces_pending_stale",
      "idx_traces_expires_active",
      "idx_traces_pending_purge",
      "idx_traces_purged_old",
    ]) {
      expect(idx[name], name).toMatch(/WHERE/);
    }
    expect(idx.idx_traces_pending_purge).toMatch(/IS NULL/);
    expect(idx.idx_traces_purged_old).toMatch(/IS NOT NULL/);
    expect(idx.idx_traces_sha256).toBeDefined();
    expect(idx.accounts_provider_id_account_id_unique).toMatch(/UNIQUE/);
  });

  it("enforces CHECK constraints and FKs", async () => {
    const uid = await seedUser(db);
    await expect(db.prepare("UPDATE traces SET state = 'bogus' WHERE 1 = 0").run()).resolves.toBeDefined(); // no rows → no check
    const id = await seedTrace(db, { ownerId: uid });
    await expect(
      db.prepare("UPDATE traces SET state = 'bogus' WHERE id = ?1").bind(id).run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      db.prepare("UPDATE traces SET compressed_bytes = 0 WHERE id = ?1").bind(id).run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      db.prepare("UPDATE user_profiles SET quota_used_bytes = -1 WHERE user_id = ?1").bind(uid).run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(db.prepare("DELETE FROM users WHERE id = ?1").bind(uid).run()).rejects.toThrow(
      /FOREIGN KEY/i,
    );
    await expect(
      db
        .prepare(
          "INSERT INTO accounts (id, user_id, provider_id, account_id, created_at, updated_at) VALUES ('x1', ?1, 'github', 'same', 1, 1), ('x2', ?1, 'github', 'same', 1, 1)",
        )
        .bind(uid)
        .run(),
    ).rejects.toThrow(/UNIQUE/i);
  });
});

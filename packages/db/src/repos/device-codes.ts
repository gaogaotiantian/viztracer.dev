import type { DeviceCodeRepo } from "@vt/contracts";

/**
 * `device_codes` rows belong to Better Auth's `deviceAuthorization` plugin (PLAN §14.6). `expires_at` is epoch
 * milliseconds (the adapter's `timestamp_ms` mode).
 */
export function createDeviceCodeRepo(db: D1Database): DeviceCodeRepo {
  return {
    async decide({ userCode, userId, decision, now }) {
      // The plugin's own approve/deny read the status and then update by id alone, so both can succeed.
      const row = await db
        .prepare(
          `UPDATE device_codes SET status = ?1
            WHERE user_code = ?2 AND user_id = ?3 AND status = 'pending' AND expires_at > ?4
        RETURNING scope`,
        )
        .bind(decision, userCode, userId, now)
        .first<{ scope: string | null }>();
      return row ? { scope: row.scope } : null;
    },
    async deleteExpired(now) {
      const res = await db.prepare("DELETE FROM device_codes WHERE expires_at <= ?1").bind(now).run();
      return res.meta.changes;
    },
  };
}

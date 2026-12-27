import {
  type AbuseReportView,
  type AuditAction,
  type AuditLogEntry,
  type CreateReportInput,
  type CreateReportResult,
  type ModerationRepo,
  newId,
  type ReportStatus,
  type SystemConfigEntry,
} from "@vt/contracts";
import type { RepoOptions } from "./shared";

export function createModerationRepo(db: D1Database, opts: RepoOptions = {}): ModerationRepo {
  const q = (sql: string, ...params: unknown[]) => db.prepare(sql).bind(...params);
  const genId = opts.newId ?? ((p: "rep" | "aud") => newId(p));

  async function isHashBlocked(sha256: string): Promise<boolean> {
    return (await q("SELECT 1 AS x FROM blocked_hashes WHERE sha256 = ?1", sha256).first()) !== null;
  }

  async function blockHash(i: {
    sha256: string;
    reason: string;
    reportedTraceId: string | null;
    blockedBy: string;
    now: number;
  }): Promise<void> {
    await q(
      "INSERT OR IGNORE INTO blocked_hashes (sha256, reason, reported_trace_id, blocked_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
      i.sha256,
      i.reason,
      i.reportedTraceId,
      i.blockedBy,
      i.now,
    ).run();
  }

  async function createReportIfUnderHourlyCap(i: CreateReportInput): Promise<CreateReportResult> {
    if (i.maxPerHour < 1) return { ok: false };
    const reportId = genId("rep");
    // The counter UPSERT only advances while count < max; the report INSERT runs only if that statement changed a
    // row (changes() > 0). Both execute in one D1 batch transaction.
    const results = await db.batch([
      q(
        `INSERT INTO hourly_report_counters (ip_prefix_hash, utc_hour, count) VALUES (?1, ?2, 1)
         ON CONFLICT (ip_prefix_hash, utc_hour) DO UPDATE SET count = count + 1 WHERE count < ?3`,
        i.reporterIpHash,
        i.utcHour,
        i.maxPerHour,
      ),
      q(
        `INSERT INTO abuse_reports (id, trace_id, reporter_ip_hash, reason, details, status, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, 'open', ?6 WHERE changes() > 0`,
        reportId,
        i.traceId,
        i.reporterIpHash,
        i.reason,
        i.details,
        i.now,
      ),
    ]);
    return results[1]?.meta.changes === 1 ? { ok: true, reportId } : { ok: false };
  }

  async function listReports(o: { status?: ReportStatus; limit: number }): Promise<AbuseReportView[]> {
    const res = await q(
      `SELECT r.id, r.trace_id, t.state AS trace_state, t.sha256 AS trace_sha256, t.owner_id AS trace_owner_id,
              r.reason, r.details, r.status, r.created_at
       FROM abuse_reports r LEFT JOIN traces t ON t.id = r.trace_id
       WHERE (?1 IS NULL OR r.status = ?1)
       ORDER BY r.created_at DESC, r.id DESC LIMIT ?2`,
      o.status ?? null,
      o.limit,
    ).all<{
      id: string;
      trace_id: string;
      trace_state: AbuseReportView["traceState"];
      trace_sha256: string | null;
      trace_owner_id: string | null;
      reason: string;
      details: string;
      status: ReportStatus;
      created_at: number;
    }>();
    return res.results.map((r) => ({
      id: r.id,
      traceId: r.trace_id,
      traceState: r.trace_state,
      traceSha256: r.trace_sha256,
      traceOwnerId: r.trace_owner_id,
      reason: r.reason,
      details: r.details,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  async function resolveReport(i: {
    id: string;
    status: Exclude<ReportStatus, "open">;
    resolvedBy: string;
    now: number;
  }): Promise<boolean> {
    const res = await q(
      "UPDATE abuse_reports SET status = ?2, resolved_by = ?3, resolved_at = ?4 WHERE id = ?1 AND status = 'open'",
      i.id,
      i.status,
      i.resolvedBy,
      i.now,
    ).run();
    return res.meta.changes === 1;
  }

  // Quarantine moves `open` reports to `quarantined`; takedown and restore also resolve the `quarantined` ones.
  async function resolveReportsForTrace(i: {
    traceId: string;
    status: Exclude<ReportStatus, "open">;
    resolvedBy: string;
    now: number;
  }): Promise<number> {
    const res = await q(
      "UPDATE abuse_reports SET status = ?2, resolved_by = ?3, resolved_at = ?4 WHERE trace_id = ?1 AND status IN ('open', 'quarantined') AND status <> ?2",
      i.traceId,
      i.status,
      i.resolvedBy,
      i.now,
    ).run();
    return res.meta.changes;
  }

  async function appendAuditLog(i: {
    adminId: string;
    action: AuditAction;
    targetId: string;
    reason: string;
    now: number;
  }): Promise<AuditLogEntry> {
    const id = genId("aud");
    await q(
      "INSERT INTO moderation_audit_log (id, admin_id, action, target_id, reason, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
      id,
      i.adminId,
      i.action,
      i.targetId,
      i.reason,
      i.now,
    ).run();
    return {
      id,
      adminId: i.adminId,
      action: i.action,
      targetId: i.targetId,
      reason: i.reason,
      createdAt: i.now,
    };
  }

  async function listAuditLog(limit: number): Promise<AuditLogEntry[]> {
    const res = await q(
      "SELECT id, admin_id, action, target_id, reason, created_at FROM moderation_audit_log ORDER BY created_at DESC, id DESC LIMIT ?1",
      limit,
    ).all<{
      id: string;
      admin_id: string;
      action: AuditAction;
      target_id: string;
      reason: string;
      created_at: number;
    }>();
    return res.results.map((r) => ({
      id: r.id,
      adminId: r.admin_id,
      action: r.action,
      targetId: r.target_id,
      reason: r.reason,
      createdAt: r.created_at,
    }));
  }

  async function getSystemConfig(key: string): Promise<SystemConfigEntry | null> {
    const r = await q("SELECT value_json, updated_at FROM system_config WHERE key = ?1", key).first<{
      value_json: string;
      updated_at: number;
    }>();
    if (!r) return null;
    try {
      return { value: JSON.parse(r.value_json) as unknown, updatedAt: r.updated_at };
    } catch {
      return null;
    }
  }

  async function setSystemConfig(key: string, value: unknown, now: number): Promise<void> {
    await q(
      `INSERT INTO system_config (key, value_json, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(value),
      now,
    ).run();
  }

  return {
    isHashBlocked,
    blockHash,
    createReportIfUnderHourlyCap,
    listReports,
    resolveReport,
    resolveReportsForTrace,
    appendAuditLog,
    listAuditLog,
    getSystemConfig,
    setSystemConfig,
  };
}

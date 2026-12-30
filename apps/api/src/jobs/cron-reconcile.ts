// Hourly Cron reconciliation (PLAN §13.2D). Every loop is paginated (LIMIT 50) and bounded per run so one invocation
// stays well inside D1's 1,000-query and Workers' subrequest limits. Orphan/drift checks are REPORT-ONLY: unknown R2
// keys are never deleted.
import {
  CRON_BATCH_SIZE,
  type DeletedTraceInfo,
  PENDING_UPLOAD_TTL_MS,
  type PurgeCandidate,
  SPONSORS_DAILY_SYNC_INTERVAL_MS,
  SYSTEM_CONFIG_KEYS,
} from "@vt/contracts";
import type { AppEnv, AppServices } from "@vt/contracts/env";
import { deleteKeys } from "@vt/storage";
import {
  runSponsorsSync,
  type SponsorsEnv,
  type SponsorsSyncResult,
  sponsorsConfigured,
} from "./sponsors-sync";

export type ReconcileServices = Pick<AppServices, "traces" | "moderation" | "obs" | "now"> &
  Partial<Pick<AppServices, "deviceCodes" | "entitlements">>;

export interface ReconcileOptions {
  /** Max 50-row batches per step (default 20 → ≤ 1,000 rows/step/run; the rest is picked up next hour). */
  maxBatchesPerStep?: number;
  /** Max R2 keys inspected by the orphan check per run (default 10,000). */
  maxOrphanScanKeys?: number;
  /** Max unknown keys listed in the report (default 20). */
  orphanSampleSize?: number;
  fetch?: typeof fetch;
}

export interface ReconcileReport {
  startedAt: number;
  finishedAt: number;
  reapedPending: number;
  expired: number;
  purged: number;
  purgeFailed: number;
  hardDeleted: number;
  prunedDailyCounters: number;
  prunedHourlyCounters: number;
  /** Abandoned CLI login codes (PLAN §14.6). */
  prunedDeviceCodes: number;
  /** GitHub Sponsors sync (once a day; `not_due` in between) and the hourly entitlement repair (PLAN §14.7). */
  sponsors: SponsorsSyncResult | { status: "not_due" };
  entitlements: { ended: number; tierChanges: number; tracesAdjusted: number };
  orphans: { scanned: number; unknown: number; sample: string[]; truncated: boolean };
  quotaDrift: { count: number; sample: { userId: string; cachedBytes: number; actualBytes: number }[] };
  /** Steps that threw or hit their per-run cap. */
  errors: string[];
  anomalies: boolean;
}

const ORPHAN_PREFIXES = ["anon/", "traces/", "quarantine/"] as const;
const KNOWN_KEYS_CHUNK = 90;

export async function runReconcile(
  env: Pick<AppEnv, "TRACE_BUCKET" | "ALERT_WEBHOOK_URL"> & SponsorsEnv,
  services: ReconcileServices,
  opts: ReconcileOptions = {},
): Promise<ReconcileReport> {
  const { traces, moderation, obs } = services;
  const maxBatches = opts.maxBatchesPerStep ?? 20;
  const sampleSize = opts.orphanSampleSize ?? 20;
  const startedAt = services.now();
  const report: ReconcileReport = {
    startedAt,
    finishedAt: startedAt,
    reapedPending: 0,
    expired: 0,
    purged: 0,
    purgeFailed: 0,
    hardDeleted: 0,
    prunedDailyCounters: 0,
    prunedHourlyCounters: 0,
    prunedDeviceCodes: 0,
    sponsors: { status: "off" },
    entitlements: { ended: 0, tierChanges: 0, tracesAdjusted: 0 },
    orphans: { scanned: 0, unknown: 0, sample: [], truncated: false },
    quotaDrift: { count: 0, sample: [] },
    errors: [],
    anomalies: false,
  };
  const bucket = env.TRACE_BUCKET;

  const step = async (name: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      report.errors.push(`${name}: ${err instanceof Error ? err.message.slice(0, 200) : "failed"}`);
    }
  };

  /** Delete `rows` from R2; on a failed chunk retry key-by-key so one bad key cannot block the rest. */
  const purgeR2 = async (rows: PurgeCandidate[]): Promise<PurgeCandidate[]> => {
    if (
      await deleteKeys(
        bucket,
        rows.map((r) => r.r2Key),
      )
    )
      return rows;
    const done: PurgeCandidate[] = [];
    for (const row of rows) if (await deleteKeys(bucket, [row.r2Key])) done.push(row);
    return done;
  };

  // 0. Pro entitlements (PLAN §14.7), before any expiry work. The sync is the daily safety net behind the webhook. It
  //    is stamped only when every check below passes, so a failed one is retried every hour. The repair ends
  //    overdue grants and fixes cached tiers and trace expiries, and runs even when GitHub or its token is unavailable.
  const entitlements = services.entitlements;
  if (entitlements) {
    await step("sponsors_sync", async () => {
      if (sponsorsConfigured(env)) {
        const last = await moderation.getSystemConfig(SYSTEM_CONFIG_KEYS.sponsorsDailySync);
        if (last && startedAt - last.updatedAt < SPONSORS_DAILY_SYNC_INTERVAL_MS) {
          report.sponsors = { status: "not_due" };
          return;
        }
      }
      const activeBefore = await entitlements.countActive("github_sponsors");
      const result = await runSponsorsSync(
        env,
        { entitlements, obs, now: services.now },
        opts.fetch ? { fetch: opts.fetch } : {},
      );
      report.sponsors = result;
      if (result.status === "failed") throw new Error(result.reason);
      // Either of these ends in sponsors losing Pro after the 72-hour grace, so they are reported while there is time.
      if (result.status === "off" && activeBefore > 0) {
        throw new Error(`not configured while ${activeBefore} Sponsors grants are active`);
      }
      if (result.status === "ok" && result.confirmed * 2 < activeBefore) {
        throw new Error(`confirmed only ${result.confirmed} of ${activeBefore} active Sponsors grants`);
      }
      // A sponsorship we cannot read is never confirmed, so its owner would lose Pro after the grace period.
      if (result.status === "ok" && result.unreadable > 0) {
        throw new Error(`${result.unreadable} sponsorships could not be read`);
      }
      if (result.status === "ok") {
        await moderation.setSystemConfig(SYSTEM_CONFIG_KEYS.sponsorsDailySync, {}, startedAt);
      }
    });
    await step("entitlements_repair", async () => {
      // The clock is read again: the sync may have confirmed a sponsorship seconds after `startedAt`, and a repair
      // dated before that would un-expire a trace that expired in between (and revive its share link).
      report.entitlements = await entitlements.repair(services.now());
    });
  }

  // 1. Stale pending uploads: R2 first, then rows (the R2 key is never lost while the row exists).
  await step("reap_stale_pending", async () => {
    for (let i = 0; i < maxBatches; i++) {
      const batch = await traces.listStalePendingBatch(startedAt, CRON_BATCH_SIZE);
      if (batch.length === 0) return;
      const done = await purgeR2(batch);
      if (done.length === 0) throw new Error("R2 delete failed for stale pending batch");
      report.reapedPending += await traces.reapStalePendingBatch(done.map((r) => r.id));
      if (done.length < batch.length) throw new Error("R2 delete failed for some stale pending keys");
      if (batch.length < CRON_BATCH_SIZE) return;
    }
    report.errors.push("reap_stale_pending: per-run batch cap reached");
  });

  // 2. Expire overdue active traces (soft-delete + quota decrement), then purge their R2 objects.
  await step("expire_overdue", async () => {
    for (let i = 0; i < maxBatches; i++) {
      const batch: DeletedTraceInfo[] = await traces.expireOverdueBatch(startedAt, CRON_BATCH_SIZE);
      if (batch.length === 0) return;
      report.expired += batch.length;
      const done = await purgeR2(batch.map((b) => ({ id: b.id, r2Key: b.r2Key })));
      if (done.length > 0) {
        report.purged += await traces.markPurgedBatch(
          done.map((d) => d.id),
          startedAt,
        );
      }
      if (batch.length < CRON_BATCH_SIZE) return;
    }
    report.errors.push("expire_overdue: per-run batch cap reached");
  });

  // 3. Retry pending R2 purges (keyset pagination so a permanently failing row cannot starve the queue).
  await step("purge_pending", async () => {
    let after: { deletedAt: number; id: string } | null = null;
    for (let i = 0; i < maxBatches; i++) {
      const batch = await traces.listPendingPurgeBatch(CRON_BATCH_SIZE, after);
      if (batch.length === 0) return;
      const done = await purgeR2(batch);
      report.purgeFailed += batch.length - done.length;
      if (done.length > 0) {
        report.purged += await traces.markPurgedBatch(
          done.map((d) => d.id),
          startedAt,
        );
      }
      const last = batch[batch.length - 1];
      if (batch.length < CRON_BATCH_SIZE || !last) return;
      after = { deletedAt: last.deletedAt, id: last.id };
    }
    report.errors.push("purge_pending: per-run batch cap reached");
  });

  // 4. Hard-delete aged metadata.
  await step("hard_delete_metadata", async () => {
    for (let i = 0; i < maxBatches; i++) {
      const n = await traces.purgeOldDeletedMetadata(startedAt, CRON_BATCH_SIZE);
      report.hardDeleted += n;
      if (n < CRON_BATCH_SIZE) return;
    }
    report.errors.push("hard_delete_metadata: per-run batch cap reached");
  });

  // 5a. Counters.
  await step("prune_counters", async () => {
    const pruned = await traces.pruneCounters(startedAt);
    report.prunedDailyCounters = pruned.daily;
    report.prunedHourlyCounters = pruned.hourly;
  });
  await step("prune_device_codes", async () => {
    report.prunedDeviceCodes = (await services.deviceCodes?.deleteExpired(startedAt)) ?? 0;
  });

  // 5b. Report-only R2 orphan check. Objects younger than the pending TTL are skipped (their row may be mid-flight).
  await step("orphan_check", async () => {
    const budget = opts.maxOrphanScanKeys ?? 10_000;
    const cutoff = startedAt - PENDING_UPLOAD_TTL_MS;
    for (const prefix of ORPHAN_PREFIXES) {
      let cursor: string | undefined;
      for (;;) {
        const remaining = budget - report.orphans.scanned;
        if (remaining <= 0) {
          report.orphans.truncated = true;
          return;
        }
        const page = await bucket.list({
          prefix,
          limit: Math.min(1000, remaining),
          ...(cursor ? { cursor } : {}),
        });
        report.orphans.scanned += page.objects.length;
        const keys = page.objects.filter((o) => o.uploaded.getTime() < cutoff).map((o) => o.key);
        for (let i = 0; i < keys.length; i += KNOWN_KEYS_CHUNK) {
          const chunk = keys.slice(i, i + KNOWN_KEYS_CHUNK);
          const known = await traces.findKnownR2Keys(chunk);
          for (const key of chunk) {
            if (known.has(key)) continue;
            report.orphans.unknown++;
            if (report.orphans.sample.length < sampleSize) report.orphans.sample.push(key);
          }
        }
        if (!page.truncated) break;
        cursor = page.cursor;
      }
    }
  });
  await step("quota_drift", async () => {
    const drift = await traces.findQuotaDrift(CRON_BATCH_SIZE);
    report.quotaDrift.count = drift.length;
    report.quotaDrift.sample = drift
      .slice(0, 10)
      .map((d) => ({ userId: d.userId, cachedBytes: d.cachedBytes, actualBytes: d.actualBytes }));
  });

  report.finishedAt = services.now();
  report.anomalies =
    report.errors.length > 0 ||
    report.purgeFailed > 0 ||
    report.orphans.unknown > 0 ||
    report.quotaDrift.count > 0;

  await step("write_report", () =>
    moderation.setSystemConfig(SYSTEM_CONFIG_KEYS.lastReconcile, report, report.finishedAt),
  );

  obs.log(report.anomalies ? "warn" : "info", "cron_reconcile", {
    reapedPending: report.reapedPending,
    expired: report.expired,
    purged: report.purged,
    purgeFailed: report.purgeFailed,
    hardDeleted: report.hardDeleted,
    orphansUnknown: report.orphans.unknown,
    quotaDrift: report.quotaDrift.count,
    errors: report.errors.length,
  });

  if (report.anomalies && env.ALERT_WEBHOOK_URL) {
    try {
      await (opts.fetch ?? fetch)(env.ALERT_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: `VizTracer reconcile anomalies: orphans=${report.orphans.unknown} drift=${report.quotaDrift.count} purgeFailed=${report.purgeFailed} errors=${report.errors.length}`,
          errors: report.errors,
        }),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      obs.log("warn", "cron_reconcile_webhook_failed");
    }
  }
  return report;
}

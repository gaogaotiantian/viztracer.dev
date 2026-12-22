import type { AdminOverviewResponse, AnalyticsEvent, ObservabilitySink } from "@vt/contracts";
import type { Logger } from "./logger";

/**
 * Analytics Engine column layout (PLAN §9). Keep in sync with `queryAnalytics30d` and the viewer worker:
 *   blobs   = [type, actorHash, traceId, country, detail]   → blob1..blob5
 *   doubles = [bytes, durationMs]                           → double1..double2
 *   indexes = [type]                                        → index1 (sampling key)
 * `actorHash` must already be a salted hash (callers pass `auth.ipPrefixHash` or a salted user hash); no raw IP
 * or user id ever reaches Analytics Engine.
 */
export const ANALYTICS_COLUMNS = {
  blobs: ["type", "actorHash", "traceId", "country", "detail"],
  doubles: ["bytes", "durationMs"],
  indexes: ["type"],
} as const;

const clip = (s: string | undefined, max: number): string => (s ?? "").slice(0, max);

export interface AnalyticsSinkOptions {
  dataset: AnalyticsEngineDataset | undefined;
  logger: Logger;
}

/** `track` writes a data point (never throws, no-op without a dataset); `log` delegates to the redacting logger. */
export function createAnalyticsSink(opts: AnalyticsSinkOptions): ObservabilitySink {
  return {
    track(e: AnalyticsEvent) {
      if (!opts.dataset) return;
      try {
        opts.dataset.writeDataPoint({
          blobs: [
            e.type,
            clip(e.actorHash, 96),
            clip(e.traceId, 64),
            clip(e.country, 8),
            clip(e.detail, 256),
          ],
          doubles: [e.bytes ?? 0, e.durationMs ?? 0],
          indexes: [e.type],
        });
      } catch (err) {
        try {
          opts.logger.log("warn", "analytics_write_failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        } catch {
          // never throw from track()
        }
      }
    },
    log(level, msg, fields) {
      opts.logger.log(level, msg, fields);
    },
  };
}

export interface QueryAnalyticsOptions {
  accountId: string | undefined;
  apiToken: string | undefined;
  /** Analytics Engine dataset name (wrangler `analytics_engine_datasets[].dataset`). */
  dataset?: string;
  fetch?: typeof fetch;
}

type Analytics30d = NonNullable<AdminOverviewResponse["analytics30d"]>;

function num(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

/**
 * Per-day uploads / views / errors / DAU for the last 30 days via the Analytics Engine SQL API. `_sample_interval`
 * weighting keeps sampled counts honest. Returns null when not configured or on ANY failure (admin overview must
 * never break because analytics is down).
 */
export async function queryAnalytics30d(opts: QueryAnalyticsOptions): Promise<Analytics30d | null> {
  if (!opts.accountId || !opts.apiToken) return null;
  const dataset = opts.dataset ?? "vt_events";
  if (!/^[A-Za-z0-9_]+$/.test(dataset) || !/^[A-Za-z0-9]+$/.test(opts.accountId)) return null;
  const doFetch = opts.fetch ?? fetch;
  const sql = `SELECT toDate(timestamp) AS day,
  SUM(IF(blob1 = 'upload_completed', _sample_interval, 0)) AS uploads,
  SUM(IF(blob1 = 'trace_viewed', _sample_interval, 0)) AS views,
  SUM(IF(blob1 = 'error_5xx', _sample_interval, 0)) AS errors,
  COUNT(DISTINCT blob2) AS actors,
  MAX(IF(blob2 = '', 1, 0)) AS has_empty_actor
FROM ${dataset}
WHERE timestamp > NOW() - INTERVAL '30' DAY
GROUP BY day
ORDER BY day ASC
FORMAT JSON`;
  try {
    const res = await doFetch(
      `https://api.cloudflare.com/client/v4/accounts/${opts.accountId}/analytics_engine/sql`,
      { method: "POST", headers: { Authorization: `Bearer ${opts.apiToken}` }, body: sql },
    );
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const data = (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return null;
    const out: Analytics30d = [];
    for (const row of data) {
      if (row === null || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      const day = typeof r.day === "string" ? r.day.slice(0, 10) : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      out.push({
        day,
        uploads: num(r.uploads),
        views: num(r.views),
        dau: Math.max(0, num(r.actors) - num(r.has_empty_actor)),
        errors: num(r.errors),
      });
    }
    return out;
  } catch {
    return null;
  }
}

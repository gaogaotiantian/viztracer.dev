import { approxRawBytes, type MeResponse } from "@vt/contracts";
import { formatBytes } from "../lib/format";
import { Card } from "./ui";

export function QuotaMeter({ me }: { me: MeResponse }) {
  const { usage, limits } = me;
  const maxBytes = limits.maxTotalBytes;
  const pct = maxBytes ? Math.min(100, (usage.usedBytes / maxBytes) * 100) : 0;
  return (
    <Card data-testid="quota-meter">
      <div className="mb-2 flex flex-wrap justify-between gap-2 text-sm">
        <div className="min-w-40 flex-1">
          <span>
            Storage: <strong>{formatBytes(usage.usedBytes)}</strong>
            {maxBytes ? ` of ${formatBytes(maxBytes)}` : ""}
          </span>
          <div className="mt-2 h-2 overflow-hidden rounded bg-slate-200" aria-hidden="true">
            <div
              className={`h-full ${pct > 90 ? "bg-red-600" : "bg-teal-600"}`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
        <span>
          Traces: <strong>{usage.traceCount}</strong>
          {limits.maxStoredTraces !== null ? ` / ${limits.maxStoredTraces}` : ""}
        </span>
        <span>
          Uploads today: <strong>{usage.dailyUploadsUsed}</strong> / {limits.maxUploadsPerDay}
        </span>
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Traces up to {formatBytes(limits.maxCompressedBytes)} compressed (about{" "}
        {formatBytes(approxRawBytes(limits))} of JSON) ·{" "}
        {limits.retentionDays === null
          ? "traces never expire while you are on Pro"
          : `traces expire after ${limits.retentionDays} days${limits.canExtendExpiry ? " (extendable)" : ""}`}
        .
      </p>
    </Card>
  );
}

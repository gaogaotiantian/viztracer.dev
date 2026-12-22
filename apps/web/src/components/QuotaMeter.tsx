import type { MeResponse } from "@vt/contracts";
import { formatBytes } from "../lib/format";

export function QuotaMeter({ me }: { me: MeResponse }) {
  const { usage, limits } = me;
  const maxBytes = limits.maxTotalBytes;
  const pct = maxBytes ? Math.min(100, (usage.usedBytes / maxBytes) * 100) : 0;
  return (
    <div className="rounded-lg bg-white p-4 ring-1 ring-slate-200" data-testid="quota-meter">
      <div className="mb-2 flex flex-wrap justify-between gap-2 text-sm">
        <span>
          Storage: <strong>{formatBytes(usage.usedBytes)}</strong>
          {maxBytes ? ` of ${formatBytes(maxBytes)}` : ""}
        </span>
        <span>
          Traces: <strong>{usage.traceCount}</strong>
          {limits.maxStoredTraces !== null ? ` / ${limits.maxStoredTraces}` : ""}
        </span>
        <span>
          Uploads today: <strong>{usage.dailyUploadsUsed}</strong> / {limits.maxUploadsPerDay}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded bg-slate-200">
        <div className={`h-full ${pct > 90 ? "bg-red-500" : "bg-teal-600"}`} style={{ width: `${pct}%` }} />
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Max {formatBytes(limits.maxCompressedBytes)} per compressed upload · traces expire after{" "}
        {limits.retentionDays} days{limits.canExtendExpiry ? " (extendable)" : ""}.
      </p>
    </div>
  );
}

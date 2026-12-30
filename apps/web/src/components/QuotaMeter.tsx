import { approxRawBytes, type MeResponse } from "@vt/contracts";
import { formatBytes } from "../lib/format";
import { Card } from "./ui";

export function QuotaMeter({ me }: { me: MeResponse }) {
  const { usage, limits } = me;
  return (
    <Card data-testid="quota-meter">
      <div className="mb-2 flex flex-wrap justify-between gap-2 text-sm">
        {/* No maximum shown: it is only a safety cap (STORAGE_SAFETY_CAP_BYTES in @vt/contracts). */}
        <span>
          Storage used: <strong>{formatBytes(usage.usedBytes)}</strong>
        </span>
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

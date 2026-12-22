import type { InspectResult } from "@vt/contracts";
import { formatBytes, formatDurationMs } from "../lib/format";
import { Badge } from "./ui";

export function InspectSummary({ result }: { result: InspectResult }) {
  const s = result.sensitiveCounts;
  return (
    <div className="space-y-2 text-sm" data-testid="inspect-summary">
      <div className="flex flex-wrap gap-2">
        <Badge tone={result.viztracerVersion ? "neutral" : "warn"}>
          VizTracer {result.viztracerVersion ?? "version unknown"}
        </Badge>
        {result.scrubSupported ? (
          <Badge tone="ok">Scrubbing supported</Badge>
        ) : (
          <Badge tone="warn">Scrubbing unsupported (needs VizTracer ≥ 2.0.0 format)</Badge>
        )}
        {result.hasSourceCode ? (
          <Badge tone="warn">
            Contains source code ({result.sourceFileCount} files, {formatBytes(result.sourceCodeBytes)})
          </Badge>
        ) : (
          <Badge tone="ok">No embedded source code</Badge>
        )}
        {result.overflow && <Badge tone="warn">Buffer overflowed during tracing</Badge>}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-slate-700 sm:grid-cols-4">
        <dt className="text-slate-500">File</dt>
        <dd>
          {formatBytes(result.originalBytes)}
          {result.isGzipped ? " gz" : ""}
        </dd>
        <dt className="text-slate-500">Uncompressed</dt>
        <dd>{formatBytes(result.decompressedBytes)}</dd>
        <dt className="text-slate-500">Events</dt>
        <dd>{result.eventCount.toLocaleString()}</dd>
        <dt className="text-slate-500">Duration</dt>
        <dd>{formatDurationMs(result.durationMs)}</dd>
        <dt className="text-slate-500">Processes / threads</dt>
        <dd>
          {result.processCount} / {result.threadCount}
        </dd>
        <dt className="text-slate-500">Sensitive events</dt>
        <dd className="col-span-1 sm:col-span-3">
          args {s.funcArgs} · return values {s.returnValue} · print {s.print} · logging {s.logging} · audit{" "}
          {s.audit}
        </dd>
      </dl>
    </div>
  );
}

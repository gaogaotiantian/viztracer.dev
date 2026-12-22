import type { AbuseReportView, AdminOverviewResponse, GuardrailUpdateRequest } from "@vt/contracts";
import { useCallback, useEffect, useState } from "react";
import { Badge, Button, ErrorText, PageTitle } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { formatBytes, formatDate } from "../lib/format";

type ReportStatus = AbuseReportView["status"];
type GuardrailMode = AdminOverviewResponse["guardrail"]["mode"];

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-lg bg-white p-3 ring-1 ring-slate-200">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="text-xl font-semibold">{value}</div>
    </div>
  );
}

export function AdminPage() {
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [reports, setReports] = useState<AbuseReportView[]>([]);
  const [status, setStatus] = useState<ReportStatus>("open");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [o, r] = await Promise.all([api.admin.overview(), api.admin.reports({ status })]);
      setOverview(o);
      setReports(r.items);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [status]);
  useEffect(() => {
    void load();
  }, [load]);

  async function act(label: string, fn: () => Promise<unknown>) {
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(`${label}: done`);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function askReason(what: string): string | null {
    const r = window.prompt(`Reason for ${what} (required)`);
    return r?.trim() ? r.trim().slice(0, 500) : null;
  }

  if (!overview) {
    return (
      <div className="mx-auto max-w-6xl px-4 py-6">
        <ErrorText>{error}</ErrorText>
        {!error && <p className="text-sm text-slate-500">Loading…</p>}
      </div>
    );
  }
  const o = overview;
  const storagePct =
    o.storage.maxBytes > 0 ? Math.min(100, (o.storage.totalBytes / o.storage.maxBytes) * 100) : 0;

  return (
    <div className="mx-auto max-w-6xl space-y-6 px-4 py-6">
      <PageTitle>Admin</PageTitle>
      <ErrorText>{error}</ErrorText>
      {notice && <p className="text-sm text-emerald-700">{notice}</p>}

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Users" value={o.users.total} />
        <Stat label="New 24h / 7d / 30d" value={`${o.users.new24h} / ${o.users.new7d} / ${o.users.new30d}`} />
        <Stat label="Active traces" value={o.traces.active} />
        <Stat
          label="Pending / quarantined / purge"
          value={`${o.traces.pending} / ${o.traces.quarantined} / ${o.traces.pendingPurge}`}
        />
      </section>

      <section className="space-y-2 rounded-lg bg-white p-4 ring-1 ring-slate-200">
        <h2 className="font-semibold">Storage vs Upload Cost Guardrail</h2>
        <div className="text-sm">
          {formatBytes(o.storage.totalBytes)} of {formatBytes(o.storage.maxBytes)} (anon{" "}
          {formatBytes(o.storage.anonBytes)}, registered {formatBytes(o.storage.registeredBytes)}) ·{" "}
          {o.guardrail.tripped ? (
            <Badge tone="bad">uploads paused</Badge>
          ) : (
            <Badge tone="ok">uploads open</Badge>
          )}
        </div>
        <div className="h-2 overflow-hidden rounded bg-slate-200">
          <div
            className={`h-full ${storagePct > 80 ? "bg-red-500" : "bg-teal-600"}`}
            style={{ width: `${storagePct}%` }}
          />
        </div>
        <GuardrailForm
          current={o.guardrail}
          onSave={(body) => act("Guardrail update", () => api.admin.updateGuardrail(body))}
        />
      </section>

      <section className="space-y-2 rounded-lg bg-white p-4 ring-1 ring-slate-200">
        <h2 className="font-semibold">Top storage users</h2>
        <table className="w-full text-left text-sm">
          <thead className="text-xs uppercase text-slate-500">
            <tr>
              <th>User</th>
              <th>Used</th>
              <th>Traces</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {o.topUsers.map((u) => (
              <tr key={u.userId} className="border-t border-slate-100">
                <td className="py-1">
                  {u.email} <span className="font-mono text-xs text-slate-400">{u.userId}</span>
                </td>
                <td>{formatBytes(u.usedBytes)}</td>
                <td>{u.traceCount}</td>
                <td className="text-right">
                  <Button
                    variant="ghost"
                    onClick={() => {
                      const reason = askReason("suspension");
                      if (reason)
                        void act("Suspend", () =>
                          api.admin.suspendUser(u.userId, { suspended: true, reason }),
                        );
                    }}
                  >
                    Suspend
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      const reason = askReason("unsuspension");
                      if (reason)
                        void act("Unsuspend", () =>
                          api.admin.suspendUser(u.userId, { suspended: false, reason }),
                        );
                    }}
                  >
                    Unsuspend
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {o.analytics30d && (
        <section className="space-y-2 rounded-lg bg-white p-4 ring-1 ring-slate-200">
          <h2 className="font-semibold">Last 30 days</h2>
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase text-slate-500">
              <tr>
                <th>Day</th>
                <th>Uploads</th>
                <th>Views</th>
                <th>DAU</th>
                <th>5xx</th>
              </tr>
            </thead>
            <tbody>
              {o.analytics30d.map((d) => (
                <tr key={d.day} className="border-t border-slate-100">
                  <td>{d.day}</td>
                  <td>{d.uploads}</td>
                  <td>{d.views}</td>
                  <td>{d.dau}</td>
                  <td>{d.errors}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="space-y-2 rounded-lg bg-white p-4 ring-1 ring-slate-200">
        <div className="flex items-center gap-2">
          <h2 className="font-semibold">Abuse queue</h2>
          <select
            value={status}
            onChange={(e) => setStatus(e.currentTarget.value as ReportStatus)}
            className="rounded border border-slate-300 px-1 text-sm"
            aria-label="Report status"
          >
            <option value="open">Open</option>
            <option value="quarantined">Quarantined</option>
            <option value="taken_down">Taken down</option>
            <option value="dismissed">Dismissed</option>
          </select>
        </div>
        {reports.length === 0 && <p className="text-sm text-slate-500">No reports.</p>}
        <ul className="space-y-2">
          {reports.map((r) => (
            <li key={r.id} className="rounded-md bg-slate-50 p-3 text-sm" data-testid="abuse-report">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="warn">{r.reason}</Badge>
                <span className="font-mono text-xs">{r.traceId}</span>
                <span className="text-xs text-slate-500">
                  trace: {r.traceState ?? "gone"} · {formatDate(r.createdAt)}
                </span>
              </div>
              {r.details && <p className="mt-1 whitespace-pre-wrap text-slate-700">{r.details}</p>}
              <div className="mt-2 flex flex-wrap gap-1">
                <Button
                  variant="secondary"
                  onClick={() => {
                    const reason = askReason("quarantine");
                    if (reason) void act("Quarantine", () => api.admin.quarantine(r.traceId, { reason }));
                  }}
                >
                  Quarantine
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => void act("Restore", () => api.admin.restore(r.traceId))}
                >
                  Restore
                </Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    const reason = askReason("takedown");
                    if (!reason) return;
                    const suspendOwner = r.traceOwnerId !== null && window.confirm("Also suspend the owner?");
                    void act("Takedown", () => api.admin.takedown(r.traceId, { reason, suspendOwner }));
                  }}
                >
                  Takedown
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => void act("Dismiss", () => api.admin.dismissReport(r.id, {}))}
                >
                  Dismiss
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-2 rounded-lg bg-white p-4 ring-1 ring-slate-200">
        <h2 className="font-semibold">Last Cron reconcile</h2>
        <pre className="max-h-80 overflow-auto rounded bg-slate-900 p-3 text-xs text-slate-100">
          {o.lastReconcile ? JSON.stringify(o.lastReconcile, null, 2) : "No report yet."}
        </pre>
      </section>
    </div>
  );
}

function GuardrailForm({
  current,
  onSave,
}: {
  current: AdminOverviewResponse["guardrail"];
  onSave(body: GuardrailUpdateRequest): void;
}) {
  const [mode, setMode] = useState<GuardrailMode>(current.mode);
  const [gb, setGb] = useState(String(current.maxStorageGb));
  const [daily, setDaily] = useState(String(current.maxDailyUploads));
  const gbNum = Number(gb);
  const dailyNum = Number(daily);
  const valid = gbNum > 0 && Number.isInteger(dailyNum) && dailyNum > 0;
  return (
    <form
      className="flex flex-wrap items-end gap-2 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) onSave({ mode, maxStorageGb: gbNum, maxDailyUploads: dailyNum });
      }}
    >
      <label>
        <span className="block text-xs text-slate-500">Mode</span>
        <select
          value={mode}
          onChange={(e) => setMode(e.currentTarget.value as GuardrailMode)}
          className="rounded border border-slate-300 px-1 py-0.5"
        >
          <option value="auto">auto</option>
          <option value="force_on">force_on (pause uploads)</option>
          <option value="force_off">force_off</option>
        </select>
      </label>
      <label>
        <span className="block text-xs text-slate-500">Max storage (GiB)</span>
        <input
          value={gb}
          onChange={(e) => setGb(e.currentTarget.value)}
          className="w-24 rounded border border-slate-300 px-1"
        />
      </label>
      <label>
        <span className="block text-xs text-slate-500">Max uploads/day</span>
        <input
          value={daily}
          onChange={(e) => setDaily(e.currentTarget.value)}
          className="w-24 rounded border border-slate-300 px-1"
        />
      </label>
      <Button type="submit" variant="secondary" disabled={!valid}>
        Save guardrail
      </Button>
    </form>
  );
}

import type {
  AbuseReportView,
  AdminEntitlementsResponse,
  AdminOverviewResponse,
  GuardrailUpdateRequest,
} from "@vt/contracts";
import { useCallback, useEffect, useState } from "react";
import {
  Badge,
  Button,
  CARD,
  CARD_PAD,
  ErrorText,
  FIELD,
  FIELD_SM,
  Modal,
  PageTitle,
  SectionTitle,
} from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { formatBytes, formatDate } from "../lib/format";
import { useSession } from "../lib/session";

type ReportStatus = AbuseReportView["status"];
type GuardrailMode = AdminOverviewResponse["guardrail"]["mode"];
type TopUserStatus = AdminOverviewResponse["topUsers"][number]["status"];

const STATUS_TONE: Record<TopUserStatus, "ok" | "bad" | "neutral"> = {
  active: "ok",
  suspended: "bad",
  deleting: "neutral",
};

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className={`${CARD} p-4`}>
      <div className="text-xs text-slate-500">{label}</div>
      <div className="text-xl font-semibold">{value}</div>
    </div>
  );
}

export function AdminPage() {
  const { me } = useSession();
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [reports, setReports] = useState<AbuseReportView[]>([]);
  const [status, setStatus] = useState<ReportStatus>("open");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [action, setAction] = useState<{
    title: string;
    target: string;
    owner?: boolean;
    danger?: boolean;
    run(reason: string, suspendOwner: boolean): Promise<unknown>;
  } | null>(null);
  const [reason, setReason] = useState("");
  const [suspendOwner, setSuspendOwner] = useState(false);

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

  if (!overview) {
    return (
      <div className="mx-auto max-w-6xl px-4 py-6">
        <ErrorText>{error}</ErrorText>
        {!error && <p className="text-sm text-slate-500">Loading…</p>}
      </div>
    );
  }
  const o = overview;
  // The guardrail counts unpaid storage only; Pro storage is quota-capped and paid for.
  const unpaidBytes = o.storage.totalBytes - o.storage.proBytes;
  const storagePct = o.storage.maxBytes > 0 ? Math.min(100, (unpaidBytes / o.storage.maxBytes) * 100) : 0;

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 px-4 py-6">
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

      <section className={`${CARD} ${CARD_PAD} space-y-3`}>
        <SectionTitle>Storage vs Upload Cost Guardrail</SectionTitle>
        <div className="text-sm">
          {formatBytes(unpaidBytes)} of {formatBytes(o.storage.maxBytes)} unpaid (anon{" "}
          {formatBytes(o.storage.anonBytes)}, registered {formatBytes(o.storage.registeredBytes)}) · Pro{" "}
          {formatBytes(o.storage.proBytes)} not counted ·{" "}
          {o.guardrail.tripped ? (
            <Badge tone="bad">uploads paused</Badge>
          ) : (
            <Badge tone="ok">uploads open</Badge>
          )}
        </div>
        <div className="h-2 overflow-hidden rounded bg-slate-200">
          <div
            className={`h-full ${storagePct > 80 ? "bg-red-600" : "bg-teal-600"}`}
            style={{ width: `${storagePct}%` }}
          />
        </div>
        <GuardrailForm
          current={o.guardrail}
          onSave={(body) => act("Guardrail update", () => api.admin.updateGuardrail(body))}
        />
      </section>

      <ProGrants onError={setError} />

      <section className={`${CARD} ${CARD_PAD} space-y-3`}>
        <SectionTitle>Top storage users</SectionTitle>
        <div className="overflow-x-auto">
          {/* Below sm each row stacks: email, then usage · traces, then actions. */}
          <table className="block w-full text-left text-sm sm:table">
            <thead className="hidden text-xs uppercase text-slate-500 sm:table-header-group">
              <tr>
                <th className="px-3 py-2">User</th>
                <th className="px-3 py-2">Used</th>
                <th className="px-3 py-2">Traces</th>
                <th className="px-3 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="block sm:table-row-group">
              {o.topUsers.map((u) => (
                <tr key={u.userId} className="block border-t border-slate-100 py-2 sm:table-row sm:py-0">
                  <td className="block px-3 [overflow-wrap:anywhere] sm:table-cell sm:py-2">
                    {u.email} <span className="font-mono text-xs text-slate-500">{u.userId}</span>{" "}
                    <Badge tone={STATUS_TONE[u.status]}>{u.status}</Badge>
                  </td>
                  <td className="inline-block px-3 whitespace-nowrap sm:table-cell sm:py-2">
                    {formatBytes(u.usedBytes)}
                  </td>
                  <td className="inline-block whitespace-nowrap text-slate-600 sm:table-cell sm:px-3 sm:py-2 sm:text-inherit">
                    {u.traceCount}
                    <span className="sm:hidden"> traces</span>
                  </td>
                  <td className="block px-3 pt-1 sm:table-cell sm:py-2">
                    <div className="flex flex-wrap gap-2 sm:justify-end">
                      {u.status === "active" && u.userId !== me?.user?.id && (
                        <Button
                          size="sm"
                          variant="danger-outline"
                          onClick={() =>
                            setAction({
                              title: "Suspend user",
                              target: `${u.email} (${u.userId})`,
                              danger: true,
                              run: (reason) => api.admin.suspendUser(u.userId, { suspended: true, reason }),
                            })
                          }
                        >
                          Suspend
                        </Button>
                      )}
                      {u.status === "suspended" && (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() =>
                            setAction({
                              title: "Unsuspend user",
                              target: `${u.email} (${u.userId})`,
                              run: (reason) => api.admin.suspendUser(u.userId, { suspended: false, reason }),
                            })
                          }
                        >
                          Unsuspend
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {o.analytics30d && (
        <section className={`${CARD} ${CARD_PAD} space-y-3`}>
          <SectionTitle>Last 30 days</SectionTitle>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-3 py-2">Day</th>
                  <th className="px-3 py-2">Uploads</th>
                  <th className="px-3 py-2">Views</th>
                  <th className="px-3 py-2">DAU</th>
                  <th className="px-3 py-2">5xx</th>
                </tr>
              </thead>
              <tbody>
                {o.analytics30d.map((d) => (
                  <tr key={d.day} className="border-t border-slate-100">
                    <td className="px-3 py-1.5">{d.day}</td>
                    <td className="px-3 py-1.5">{d.uploads}</td>
                    <td className="px-3 py-1.5">{d.views}</td>
                    <td className="px-3 py-1.5">{d.dau}</td>
                    <td className="px-3 py-1.5">{d.errors}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className={`${CARD} ${CARD_PAD} space-y-3`}>
        <div className="flex items-center gap-2">
          <SectionTitle>Abuse queue</SectionTitle>
          <select
            value={status}
            onChange={(e) => setStatus(e.currentTarget.value as ReportStatus)}
            className={FIELD_SM}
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
                <span className="font-mono text-xs break-all">{r.traceId}</span>
                <span className="text-xs text-slate-500">
                  trace: {r.traceState ?? "gone"} · {formatDate(r.createdAt)}
                </span>
              </div>
              {r.details && (
                <p className="mt-1 whitespace-pre-wrap text-slate-700 [overflow-wrap:anywhere]">
                  {r.details}
                </p>
              )}
              <div className="mt-2 flex flex-wrap gap-2">
                {r.traceState === "active" && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      setAction({
                        title: "Quarantine trace",
                        target: r.traceId,
                        run: (reason) => api.admin.quarantine(r.traceId, { reason }),
                      })
                    }
                  >
                    Quarantine
                  </Button>
                )}
                {r.traceState === "quarantined" && r.traceOwnerId !== null && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void act("Restore", () => api.admin.restore(r.traceId))}
                  >
                    Restore
                  </Button>
                )}
                {/* Also for deleted traces: takedown blocks the file from being uploaded again. */}
                {r.traceState !== null && r.traceState !== "pending" && (
                  <Button
                    size="sm"
                    variant="danger-outline"
                    onClick={() =>
                      setAction({
                        title: "Take down trace",
                        target: r.traceId,
                        danger: true,
                        owner: r.traceOwnerId !== null && r.traceOwnerId !== me?.user?.id,
                        run: (reason, suspendOwner) =>
                          api.admin.takedown(r.traceId, { reason, suspendOwner }),
                      })
                    }
                  >
                    Takedown
                  </Button>
                )}
                {r.status === "open" && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void act("Dismiss", () => api.admin.dismissReport(r.id, {}))}
                  >
                    Dismiss
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>

      {action && (
        <Modal
          title={action.title}
          onClose={() => {
            setAction(null);
            setReason("");
            setSuspendOwner(false);
          }}
        >
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              const value = reason.trim();
              if (!value) return;
              const current = action;
              setAction(null);
              setReason("");
              setSuspendOwner(false);
              void act(current.title, () => current.run(value, suspendOwner));
            }}
          >
            <p className="text-sm [overflow-wrap:anywhere]">Target: {action.target}</p>
            <label className="block space-y-1 text-sm">
              <span>Reason (required)</span>
              <textarea
                required
                maxLength={500}
                value={reason}
                onChange={(event) => setReason(event.currentTarget.value)}
                className={`block w-full ${FIELD}`}
              />
            </label>
            {action.owner && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={suspendOwner}
                  onChange={(event) => setSuspendOwner(event.currentTarget.checked)}
                />{" "}
                Also suspend the owner
              </label>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="secondary"
                onClick={() => {
                  setAction(null);
                  setReason("");
                  setSuspendOwner(false);
                }}
              >
                Cancel
              </Button>
              <Button type="submit" variant={action.danger ? "danger" : "primary"} disabled={!reason.trim()}>
                {action.title}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      <section className={`${CARD} ${CARD_PAD} space-y-3`}>
        <SectionTitle>Last Cron reconcile</SectionTitle>
        <pre className="max-h-80 overflow-auto rounded bg-slate-900 p-3 text-xs text-slate-100">
          {o.lastReconcile ? JSON.stringify(o.lastReconcile, null, 2) : "No report yet."}
        </pre>
      </section>
    </div>
  );
}

/** Look up a user's Pro grants, grant Pro by hand, and revoke a manual grant (PLAN §14.7). */
function ProGrants({ onError }: { onError(message: string | null): void }) {
  const [userId, setUserId] = useState("");
  const [days, setDays] = useState("");
  const [reason, setReason] = useState("");
  const [shown, setShown] = useState<{ userId: string; data: AdminEntitlementsResponse } | null>(null);

  async function run(target: string, fn: () => Promise<AdminEntitlementsResponse>) {
    onError(null);
    try {
      setShown({ userId: target, data: await fn() });
    } catch (e) {
      onError(errorMessage(e));
    }
  }
  const target = userId.trim();
  return (
    <section className={`${CARD} ${CARD_PAD} space-y-3`}>
      <SectionTitle>Pro grants</SectionTitle>
      <form
        className="flex flex-wrap items-end gap-2 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          if (target) void run(target, () => api.admin.listEntitlements(target));
        }}
      >
        <input
          value={userId}
          onChange={(e) => setUserId(e.currentTarget.value)}
          className={`min-w-56 flex-1 ${FIELD_SM}`}
          placeholder="User ID"
          aria-label="User ID"
        />
        <Button type="submit" variant="secondary" size="sm" disabled={!target}>
          Look up
        </Button>
        <input
          value={days}
          onChange={(e) => setDays(e.currentTarget.value)}
          className={`w-24 ${FIELD_SM}`}
          inputMode="numeric"
          placeholder="Days"
          aria-label="Days (empty: until revoked)"
        />
        <input
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
          className={`min-w-40 flex-1 ${FIELD_SM}`}
          placeholder="Reason"
          aria-label="Reason"
        />
        <Button
          size="sm"
          disabled={!target || !reason.trim() || (days.trim() !== "" && !/^[1-9]\d{0,3}$/.test(days.trim()))}
          onClick={() =>
            void run(target, () =>
              api.admin.grantEntitlement(target, {
                tier: "pro",
                reason: reason.trim(),
                ...(days.trim() === "" ? {} : { days: Number(days.trim()) }),
              }),
            )
          }
        >
          Grant Pro
        </Button>
      </form>
      {shown && (
        <div className="space-y-2 text-sm">
          <p>
            <span className="[overflow-wrap:anywhere]">{shown.userId}</span> is on{" "}
            <strong>{shown.data.tier}</strong>.
          </p>
          {shown.data.items.length === 0 && <p className="text-slate-500">No grants.</p>}
          <ul className="space-y-1">
            {shown.data.items.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center gap-2">
                <Badge tone={item.status === "active" ? "ok" : "neutral"}>{item.status}</Badge>
                <span>
                  {item.tier} · {item.source} · confirmed {formatDate(item.lastVerifiedAt)}
                  {item.currentPeriodEnd === null ? "" : ` · ends ${formatDate(item.currentPeriodEnd)}`}
                </span>
                {item.source === "manual" && item.status === "active" && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!reason.trim()}
                    title={reason.trim() ? undefined : "Enter a reason first"}
                    onClick={() =>
                      void run(shown.userId, () =>
                        api.admin.revokeEntitlement(item.id, { reason: reason.trim() }),
                      )
                    }
                  >
                    Revoke
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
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
      <p className="w-full text-sm text-slate-600">
        Current:{" "}
        {current.mode === "auto"
          ? "Automatic"
          : current.mode === "force_on"
            ? "Uploads paused"
            : "Uploads open"}
      </p>
      <label>
        <span className="mb-1 block text-sm font-medium">Mode</span>
        <select
          value={mode}
          onChange={(e) => setMode(e.currentTarget.value as GuardrailMode)}
          className={FIELD_SM}
        >
          <option value="auto">Automatic</option>
          <option value="force_on">Pause uploads</option>
          <option value="force_off">Keep uploads open</option>
        </select>
      </label>
      <label>
        <span className="mb-1 block text-sm font-medium">Max storage (GB)</span>
        <input value={gb} onChange={(e) => setGb(e.currentTarget.value)} className={`w-32 ${FIELD_SM}`} />
      </label>
      <label>
        <span className="mb-1 block text-sm font-medium">Max uploads/day</span>
        <input
          value={daily}
          onChange={(e) => setDaily(e.currentTarget.value)}
          className={`w-32 ${FIELD_SM}`}
        />
      </label>
      <Button type="submit" variant="secondary" size="sm" disabled={!valid}>
        Save guardrail
      </Button>
    </form>
  );
}

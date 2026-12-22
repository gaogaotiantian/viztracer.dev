import type { PublicShareResponse } from "@vt/contracts";
import { WASM_WARN_COMPRESSED_BYTES } from "@vt/contracts";
import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { ReportModal } from "../components/ReportModal";
import { Button, ErrorText, Modal } from "../components/ui";
import { ViewerIframe } from "../components/ViewerIframe";
import { WasmWarningBanner } from "../components/WasmWarningBanner";
import { VIZTRACER_URL } from "../config";
import { api, errorMessage } from "../lib/api";
import { formatBytes, formatCountdown } from "../lib/format";

export function ShareViewPage() {
  const { token = "" } = useParams();
  const [share, setShare] = useState<PublicShareResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reporting, setReporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleted, setDeleted] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setShare(await api.getShare(token));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [token]);
  useEffect(() => {
    void load();
  }, [load]);

  if (deleted) {
    return (
      <div className="mx-auto max-w-3xl p-6 text-sm">
        The trace was deleted.{" "}
        <Link to="/" className="text-teal-800 underline">
          Back home
        </Link>
      </div>
    );
  }
  if (error && !share)
    return (
      <div className="mx-auto max-w-3xl p-6">
        <ErrorText>{error}</ErrorText>
      </div>
    );
  if (!share) return <div className="p-6 text-sm text-slate-500">Loading…</div>;
  const t = share.trace;

  return (
    <div className="flex h-[calc(100vh-7rem)] flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-4 py-2 text-sm">
        <strong className="truncate" data-testid="trace-title">
          {t.title}
        </strong>
        <span className="text-slate-500">
          {formatBytes(t.compressedBytes)} · expires {formatCountdown(t.expiresAt)}
        </span>
        <div className="ml-auto flex gap-2">
          <Button variant="secondary" onClick={() => void load()}>
            Reload
          </Button>
          <Button
            variant="secondary"
            onClick={async () => {
              try {
                const fresh = await api.getShare(token);
                window.location.assign(fresh.downloadUrl);
              } catch (e) {
                setError(errorMessage(e));
              }
            }}
          >
            Download
          </Button>
          <Button variant="ghost" onClick={() => setDeleting(true)}>
            Delete…
          </Button>
          <Button variant="ghost" onClick={() => setReporting(true)} data-testid="report-button">
            Report abuse
          </Button>
          <a href={VIZTRACER_URL} className="self-center text-teal-800 hover:underline">
            Get VizTracer
          </a>
        </div>
      </div>
      <ErrorText>{error}</ErrorText>
      {t.compressedBytes > WASM_WARN_COMPRESSED_BYTES && <WasmWarningBanner />}
      <div className="min-h-0 flex-1">
        <ViewerIframe viewUrl={share.viewUrl} title={t.title} />
      </div>
      {reporting && <ReportModal shareToken={token} onClose={() => setReporting(false)} />}
      {deleting && (
        <AnonDeleteModal
          traceId={t.id}
          onClose={() => setDeleting(false)}
          onDeleted={() => setDeleted(true)}
        />
      )}
    </div>
  );
}

function AnonDeleteModal({
  traceId,
  onClose,
  onDeleted,
}: {
  traceId: string;
  onClose(): void;
  onDeleted(): void;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="Delete this upload" onClose={onClose}>
      <form
        className="space-y-3 text-sm"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api.deleteTrace(traceId, { deleteToken: value.trim() });
            onDeleted();
          } catch (err) {
            setError(errorMessage(err));
          }
        }}
      >
        <p>Paste the one-time delete token you received when uploading anonymously.</p>
        <input
          value={value}
          onChange={(e) => setValue(e.currentTarget.value)}
          className="w-full rounded-md border border-slate-300 px-2 py-1 font-mono"
          aria-label="Delete token"
          autoComplete="off"
        />
        <ErrorText>{error}</ErrorText>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={!value.trim()}>
            Delete
          </Button>
        </div>
      </form>
    </Modal>
  );
}

import { type TicketResponse, type TraceItem, WASM_WARN_COMPRESSED_BYTES } from "@vt/contracts";
import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { RefreshIcon, TrashIcon } from "../components/icons";
import { ShareModal } from "../components/ShareModal";
import { TraceUnavailable } from "../components/TraceUnavailable";
import { ActionButton, Button, ErrorText, Modal } from "../components/ui";
import { ViewerIframe } from "../components/ViewerIframe";
import { ViewerToolbar } from "../components/ViewerToolbar";
import { WasmWarningBanner } from "../components/WasmWarningBanner";
import { api, errorMessage } from "../lib/api";
import { formatBytes, formatCountdown } from "../lib/format";
import { useSession } from "../lib/session";
import { usePageTitle } from "../lib/usePageTitle";

export function TraceViewPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { refresh } = useSession();
  const [trace, setTrace] = useState<TraceItem | null>(null);
  const [ticket, setTicket] = useState<TicketResponse | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [downloadError, setDownloadError] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  usePageTitle(trace?.title);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [t, tk] = await Promise.all([api.getTrace(id), api.mintTicket(id)]);
      setTrace(t.trace);
      setTicket(tk);
    } catch (e) {
      setError(e);
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  async function download() {
    setDownloadError(false);
    try {
      const tk = await api.mintTicket(id);
      window.location.assign(tk.downloadUrl);
    } catch {
      setDownloadError(true);
    }
  }

  if (error && !trace)
    return (
      <TraceUnavailable
        error={error}
        onRetry={() => void load()}
        backTo="/dashboard"
        backLabel="Back to dashboard"
      />
    );
  if (!trace || !ticket) return <div className="p-6 text-sm text-slate-500">Loading…</div>;

  return (
    <div className="flex h-dvh flex-col">
      <ViewerToolbar
        title={trace.title}
        titleTestId="trace-title"
        meta={`${formatBytes(trace.compressedBytes)} · ${trace.visibility === "private" ? "private" : "link-shared"} · expires ${formatCountdown(trace.expiresAt)}`}
      >
        <ActionButton
          label="Reload"
          icon={<RefreshIcon className="h-4 w-4" />}
          collapse="lg"
          className="max-sm:hidden"
          onClick={() => void load()}
        />
        <Button variant="secondary" size="sm" onClick={() => void download()}>
          Download
        </Button>
        <Button size="sm" onClick={() => setSharing(true)} data-testid="share-button">
          Share
        </Button>
        <ActionButton
          label="Delete"
          variant="danger-outline"
          icon={<TrashIcon className="h-4 w-4" />}
          collapse="md"
          onClick={() => setConfirmDelete(true)}
        />
      </ViewerToolbar>
      <ErrorText>{error ? errorMessage(error) : null}</ErrorText>
      {downloadError && (
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm text-red-700" role="alert">
          Couldn't download this trace.{" "}
          <Button variant="secondary" size="sm" onClick={() => void download()}>
            Retry download
          </Button>
        </div>
      )}
      {trace.compressedBytes > WASM_WARN_COMPRESSED_BYTES && <WasmWarningBanner />}
      <div className="min-h-0 flex-1">
        <ViewerIframe viewUrl={ticket.viewUrl} title={trace.title} />
      </div>
      {sharing && <ShareModal trace={trace} onClose={() => setSharing(false)} onUpdated={setTrace} />}
      {confirmDelete && (
        <Modal title="Delete trace?" onClose={() => setConfirmDelete(false)}>
          <p className="mb-4 text-sm">This permanently deletes “{trace.title}” and revokes its share link.</p>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={async () => {
                try {
                  await api.deleteTrace(trace.id);
                  await refresh();
                  navigate("/dashboard");
                } catch (e) {
                  setConfirmDelete(false);
                  setError(e);
                }
              }}
            >
              Delete
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

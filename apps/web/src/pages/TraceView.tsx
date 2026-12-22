import { type TicketResponse, type TraceItem, WASM_WARN_COMPRESSED_BYTES } from "@vt/contracts";
import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { ShareModal } from "../components/ShareModal";
import { Button, ErrorText, Modal } from "../components/ui";
import { ViewerIframe } from "../components/ViewerIframe";
import { WasmWarningBanner } from "../components/WasmWarningBanner";
import { api, errorMessage } from "../lib/api";
import { formatBytes, formatCountdown } from "../lib/format";
import { useSession } from "../lib/session";

export function TraceViewPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { refresh } = useSession();
  const [trace, setTrace] = useState<TraceItem | null>(null);
  const [ticket, setTicket] = useState<TicketResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [t, tk] = await Promise.all([api.getTrace(id), api.mintTicket(id)]);
      setTrace(t.trace);
      setTicket(tk);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  async function download() {
    try {
      const tk = await api.mintTicket(id);
      window.location.assign(tk.downloadUrl);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  if (error && !trace)
    return (
      <div className="mx-auto max-w-3xl p-6">
        <ErrorText>{error}</ErrorText>
      </div>
    );
  if (!trace || !ticket) return <div className="p-6 text-sm text-slate-500">Loading…</div>;

  return (
    <div className="flex h-[calc(100vh-7rem)] flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-4 py-2 text-sm">
        <strong className="truncate" data-testid="trace-title">
          {trace.title}
        </strong>
        <span className="text-slate-500">
          {formatBytes(trace.compressedBytes)} · {trace.visibility === "private" ? "private" : "link-shared"}{" "}
          · expires {formatCountdown(trace.expiresAt)}
        </span>
        <div className="ml-auto flex gap-2">
          <Button variant="secondary" onClick={() => void load()}>
            Reload
          </Button>
          <Button variant="secondary" onClick={() => setSharing(true)} data-testid="share-button">
            Share
          </Button>
          <Button variant="secondary" onClick={() => void download()}>
            Download
          </Button>
          <Button variant="danger" onClick={() => setConfirmDelete(true)}>
            Delete
          </Button>
        </div>
      </div>
      <ErrorText>{error}</ErrorText>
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
                  setError(errorMessage(e));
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

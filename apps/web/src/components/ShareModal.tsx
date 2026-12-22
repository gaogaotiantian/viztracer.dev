import type { ApiClient, TraceItem } from "@vt/contracts";
import { useState } from "react";
import { api as defaultApi, errorMessage } from "../lib/api";
import { Button, CopyField, ErrorText, Modal, Notice } from "./ui";

/** Confirmation shown before a source-bearing trace becomes link-shared (PLAN §7.2). */
export function SourceShareWarning({ onConfirm, onCancel }: { onConfirm(): void; onCancel(): void }) {
  return (
    <Modal title="This trace contains source code" onClose={onCancel} testId="source-share-warning">
      <div className="space-y-3 text-sm">
        <p>
          This trace embeds Python source files. Anyone with the link will be able to read them in the
          viewer's source panel. To share without source, re-upload with{" "}
          <em>Strip embedded Python source code</em> enabled.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onCancel}>
            Keep private
          </Button>
          <Button variant="danger" onClick={onConfirm} data-testid="confirm-share-source">
            Share anyway
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Hook-like helper: change visibility, inserting the source-code warning when needed. */
export function useVisibilityChange(
  client: ApiClient,
  onUpdated: (t: TraceItem) => void,
): {
  request(trace: TraceItem, visibility: TraceItem["visibility"]): void;
  pendingWarning: TraceItem | null;
  confirm(): void;
  cancel(): void;
  busy: boolean;
  error: string | null;
} {
  const [pendingWarning, setPending] = useState<TraceItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function apply(trace: TraceItem, visibility: TraceItem["visibility"]) {
    setBusy(true);
    setError(null);
    try {
      const { trace: updated } = await client.patchTrace(trace.id, { visibility });
      onUpdated(updated);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return {
    request(trace, visibility) {
      if (visibility === trace.visibility) return;
      if (visibility === "unlisted_link" && trace.hasSourceCode) setPending(trace);
      else void apply(trace, visibility);
    },
    pendingWarning,
    confirm() {
      if (pendingWarning) void apply(pendingWarning, "unlisted_link");
      setPending(null);
    },
    cancel: () => setPending(null),
    busy,
    error,
  };
}

export function ShareModal({
  trace,
  onClose,
  onUpdated,
  client = defaultApi,
}: {
  trace: TraceItem;
  onClose(): void;
  onUpdated(t: TraceItem): void;
  client?: ApiClient;
}) {
  const vis = useVisibilityChange(client, onUpdated);
  const [rotateError, setRotateError] = useState<string | null>(null);
  return (
    <Modal title="Share" onClose={onClose} testId="share-modal">
      <div className="space-y-4 text-sm">
        <fieldset className="space-y-1">
          <legend className="mb-1 font-medium">Who can view</legend>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="visibility"
              checked={trace.visibility === "private"}
              disabled={vis.busy}
              onChange={() => vis.request(trace, "private")}
              data-testid="visibility-private"
            />
            Only me (private)
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="visibility"
              checked={trace.visibility === "unlisted_link"}
              disabled={vis.busy}
              onChange={() => vis.request(trace, "unlisted_link")}
              data-testid="visibility-unlisted"
            />
            Anyone with the link
          </label>
        </fieldset>
        {trace.shareUrl && (
          <div className="space-y-2">
            <CopyField label="Share link" value={trace.shareUrl} testId="share-url" />
            <Button
              variant="secondary"
              onClick={async () => {
                setRotateError(null);
                try {
                  const { shareUrl } = await client.rotateShare(trace.id);
                  onUpdated({ ...trace, shareUrl });
                } catch (e) {
                  setRotateError(errorMessage(e));
                }
              }}
            >
              Rotate link (old link stops working)
            </Button>
            <Notice>
              Rotating or making the trace private revokes the old link; open viewers expire within 5 minutes.
            </Notice>
          </div>
        )}
        <ErrorText>{vis.error ?? rotateError}</ErrorText>
      </div>
      {vis.pendingWarning && <SourceShareWarning onConfirm={vis.confirm} onCancel={vis.cancel} />}
    </Modal>
  );
}

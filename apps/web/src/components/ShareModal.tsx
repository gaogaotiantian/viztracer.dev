import type { ApiClient, TraceItem } from "@vt/contracts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api as defaultApi, errorCodeOf, errorMessage } from "../lib/api";
import { useOnReturn } from "../lib/useOnReturn";
import { Button, CopyField, ErrorText, Modal, Notice, Segmented } from "./ui";

/** Confirmation shown before a source-bearing trace becomes link-shared (PLAN §7.2). */
export function SourceShareWarning({ onConfirm, onCancel }: { onConfirm(): void; onCancel(): void }) {
  return (
    <Modal title="This trace contains source code" onClose={onCancel} testId="source-share-warning">
      <SourceShareWarningContent onConfirm={onConfirm} onCancel={onCancel} />
    </Modal>
  );
}

function SourceShareWarningContent({ onConfirm, onCancel }: { onConfirm(): void; onCancel(): void }) {
  return (
    <div className="space-y-4 text-sm" data-testid="source-share-warning-content">
      <p>
        This trace embeds Python source files. Anyone with the link can read them. To share without source,
        re-upload with “Strip source code” enabled.
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button autoFocus variant="secondary" onClick={onCancel}>
          Keep private
        </Button>
        <Button onClick={onConfirm} data-testid="confirm-share-source">
          Share anyway
        </Button>
      </div>
    </div>
  );
}

/** Hook-like helper: change visibility, inserting the source-code warning when needed. */
export function useVisibilityChange(
  client: ApiClient,
  onUpdated: (t: TraceItem) => void,
  onGone?: (t: TraceItem) => void,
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
      if (onGone && errorCodeOf(e) === "NOT_FOUND") onGone(trace);
      else setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return {
    request(trace, visibility) {
      // `trace` may be out of date, so "private" is always sent: skipping it could leave a live link.
      if (visibility === trace.visibility && visibility !== "private") return;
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
  // The caller's copy may predate a change made in another tab, so show nothing until it is confirmed.
  const [check, setCheck] = useState<"checking" | "ready" | { error: string }>("checking");
  const checkId = useRef(0);
  const latest = useRef({ trace, onUpdated });
  latest.current = { trace, onUpdated };
  const recheck = useCallback(async () => {
    setCheck("checking");
    const id = ++checkId.current;
    try {
      const { trace: current } = await client.getTrace(trace.id);
      if (id !== checkId.current) return;
      // Ignore a response that was overtaken by a change made here.
      if (current.updatedAt > latest.current.trace.updatedAt) latest.current.onUpdated(current);
      setCheck("ready");
    } catch (e) {
      if (id === checkId.current) setCheck({ error: errorMessage(e) });
    }
  }, [client, trace.id]);
  useEffect(() => {
    void recheck();
    return () => {
      checkId.current++;
    };
  }, [recheck]);
  useOnReturn(() => void recheck());
  const visibilityRef = useRef<HTMLDivElement>(null);
  const hadWarning = useRef(false);
  useLayoutEffect(() => {
    if (hadWarning.current && !vis.pendingWarning) {
      visibilityRef.current?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')?.focus();
    }
    hadWarning.current = Boolean(vis.pendingWarning);
  }, [vis.pendingWarning]);
  return (
    <Modal
      title={vis.pendingWarning ? "This trace contains source code" : "Share trace"}
      onClose={vis.pendingWarning ? vis.cancel : onClose}
      testId="share-modal"
    >
      {vis.pendingWarning ? (
        <div data-testid="source-share-warning">
          <SourceShareWarningContent onConfirm={vis.confirm} onCancel={vis.cancel} />
        </div>
      ) : check === "checking" ? (
        <p role="status" className="text-sm text-slate-500">
          Checking who can view this trace…
        </p>
      ) : check !== "ready" ? (
        <div className="space-y-3">
          <ErrorText>Couldn't check who can view this trace. {check.error}</ErrorText>
          <Button variant="secondary" onClick={() => void recheck()}>
            Try again
          </Button>
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          <p className="break-words font-medium">{trace.title}</p>
          <div className="space-y-2" ref={visibilityRef}>
            <p className="font-medium">Who can view</p>
            <Segmented
              role="radio"
              label="Who can view"
              value={trace.visibility}
              onChange={(value) => vis.request(trace, value)}
              disabled={vis.busy}
              options={[
                { value: "private", label: "Only me", testId: "visibility-private" },
                { value: "unlisted_link", label: "Anyone with the link", testId: "visibility-unlisted" },
              ]}
            />
          </div>
          {trace.shareUrl && (
            <div className="space-y-2">
              <CopyField label="Share link" value={trace.shareUrl} testId="share-url" primary />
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
                Rotate link
              </Button>
              <Notice>
                Rotating or making this trace private revokes the link. Open viewers expire within 5 minutes.
              </Notice>
            </div>
          )}
          <ErrorText>{vis.error ?? rotateError}</ErrorText>
        </div>
      )}
    </Modal>
  );
}

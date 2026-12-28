import type { ApiClient, PublicShareResponse } from "@vt/contracts";
import { WASM_WARN_COMPRESSED_BYTES } from "@vt/contracts";
import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { FlagIcon, RefreshIcon, TrashIcon } from "../components/icons";
import { ReportModal } from "../components/ReportModal";
import { TraceUnavailable } from "../components/TraceUnavailable";
import { ActionButton, Button, ErrorText, FIELD, Modal, textLink } from "../components/ui";
import { ViewerIframe } from "../components/ViewerIframe";
import { ViewerToolbar } from "../components/ViewerToolbar";
import { WasmWarningBanner } from "../components/WasmWarningBanner";
import { VIZTRACER_URL } from "../config";
import { api, errorCodeOf, errorMessage } from "../lib/api";
import { formatBytes, formatCountdown } from "../lib/format";
import { usePageTitle } from "../lib/usePageTitle";

export function ShareViewPage() {
  const { token = "" } = useParams();
  const [share, setShare] = useState<PublicShareResponse | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [downloadError, setDownloadError] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleted, setDeleted] = useState(false);
  usePageTitle(deleted ? "Trace deleted" : share?.trace.title);

  const load = useCallback(async () => {
    setError(null);
    try {
      setShare(await api.getShare(token));
    } catch (e) {
      setError(e);
    }
  }, [token]);
  useEffect(() => {
    void load();
  }, [load]);

  async function download() {
    setDownloadError(false);
    try {
      const fresh = await api.getShare(token);
      window.location.assign(fresh.downloadUrl);
    } catch {
      setDownloadError(true);
    }
  }

  if (deleted) {
    return (
      <div className="mx-auto max-w-3xl p-6 text-sm">
        The trace was deleted.{" "}
        <Link to="/" className={`${textLink} underline`}>
          Back home
        </Link>
      </div>
    );
  }
  if (error && !share)
    return <TraceUnavailable error={error} onRetry={() => void load()} backTo="/" backLabel="Back home" />;
  if (!share) return <div className="p-6 text-sm text-slate-500">Loading…</div>;
  const t = share.trace;

  return (
    <div className="flex h-dvh flex-col">
      <ViewerToolbar
        title={t.title}
        titleTestId="trace-title"
        meta={`${formatBytes(t.compressedBytes)} · expires ${formatCountdown(t.expiresAt)}`}
      >
        <ActionButton
          label="Reload"
          icon={<RefreshIcon className="h-4 w-4" />}
          collapse="lg"
          className="max-sm:hidden"
          onClick={() => void load()}
        />
        <Button size="sm" onClick={() => void download()}>
          Download
        </Button>
        {t.hasDeleteToken && (
          <ActionButton
            label="Delete"
            variant="danger-outline"
            icon={<TrashIcon className="h-4 w-4" />}
            collapse="md"
            onClick={() => setDeleting(true)}
          />
        )}
        <ActionButton
          label="Report abuse"
          icon={<FlagIcon className="h-4 w-4" />}
          collapse="md"
          onClick={() => setReporting(true)}
          data-testid="report-button"
        />
        <span className="flex items-center gap-1.5 pl-1 text-xs max-sm:pl-0">
          <a href={VIZTRACER_URL} className={`whitespace-nowrap ${textLink}`}>
            Get VizTracer
          </a>
          <span aria-hidden="true">·</span>
          <Link to="/legal/terms" className={`whitespace-nowrap ${textLink}`}>
            Terms
          </Link>
          <span aria-hidden="true">·</span>
          <Link to="/legal/dmca" className={`whitespace-nowrap ${textLink}`}>
            Copyright &amp; Abuse
          </Link>
        </span>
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

export function AnonDeleteModal({
  traceId,
  onClose,
  onDeleted,
  client = api,
}: {
  traceId: string;
  onClose(): void;
  onDeleted(): void;
  client?: ApiClient;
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
            await client.deleteTrace(traceId, { deleteToken: value.trim() });
            onDeleted();
          } catch (err) {
            setError(
              errorCodeOf(err) === "NOT_FOUND"
                ? "That delete token doesn't match this trace, or the trace was already deleted."
                : errorMessage(err),
            );
          }
        }}
      >
        <p>Paste the one-time delete token you received when uploading anonymously.</p>
        <input
          value={value}
          onChange={(e) => setValue(e.currentTarget.value)}
          className={`w-full font-mono ${FIELD}`}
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

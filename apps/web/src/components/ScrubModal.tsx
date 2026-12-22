import type { ApiClient, InspectResult, MeResponse, PrepareOptions, UploadResponse } from "@vt/contracts";
import { type ComponentType, useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useBlocker } from "react-router";
import { api as defaultApi, errorMessage, messageForCode } from "../lib/api";
import { formatBytes } from "../lib/format";
import { getScrubberClient, type ScrubberClient, type ScrubPhase } from "../lib/scrubberClient";
import { defaultTitle, parseTags, uploadPrepared } from "../lib/upload";
import { InspectSummary } from "./InspectSummary";
import { SignInButtons } from "./SignInButtons";
import { TurnstileWidget } from "./TurnstileWidget";
import { Button, CopyField, ErrorText, Modal, Notice, Progress } from "./ui";

export const ANONYMIZED_PREFIX = "<project>/";

export interface ScrubModalDeps {
  scrubber?: ScrubberClient;
  api?: ApiClient;
  Turnstile?: ComponentType<{ onToken(token: string | null): void }>;
}

type Mode = "scrub" | "unmodified";
type Stage =
  | { kind: "form" }
  | { kind: "working"; label: string; percent: number | null }
  | { kind: "uploading" }
  | { kind: "done"; result: UploadResponse };

function preventUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = "";
}

const PHASE_LABEL: Record<ScrubPhase, string> = {
  decompressing: "Decompressing",
  scanning: "Scanning",
  rewriting: "Scrubbing",
  compressing: "Compressing",
  hashing: "Hashing",
};

/** Builds the scrubber options from the modal's choices (exported for tests). */
export function buildPrepareOptions(
  mode: Mode,
  stripSourceCode: boolean,
  anonymize: boolean,
  detectedPrefix: string | null,
): PrepareOptions {
  if (mode === "unmodified") return { scrub: false };
  return {
    scrub: true,
    stripSourceCode,
    ...(anonymize && detectedPrefix
      ? { anonymizePathPrefix: { from: detectedPrefix, to: ANONYMIZED_PREFIX } }
      : {}),
  };
}

export function ScrubModal({
  file,
  inspect,
  me,
  onClose,
  deps = {},
}: {
  file: File;
  inspect: InspectResult;
  me: MeResponse;
  onClose(): void;
  deps?: ScrubModalDeps;
}) {
  const client = deps.api ?? defaultApi;
  const Turnstile = deps.Turnstile ?? TurnstileWidget;
  const isAnon = me.user === null;
  const limits = me.limits;
  const prefix = inspect.detectedPathPrefix;

  const [mode, setMode] = useState<Mode>(isAnon || inspect.scrubSupported ? "scrub" : "unmodified");
  const [strip, setStrip] = useState(true);
  const [anonymize, setAnonymize] = useState(prefix !== null);
  const [title, setTitle] = useState(defaultTitle(file.name));
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: "form" });
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const operationRef = useRef<AbortController | null>(null);
  const uploadingRef = useRef(false);
  const blocker = useBlocker(useCallback(() => uploadingRef.current, []));

  useEffect(() => {
    if (stage.kind === "form" || stage.kind === "done") {
      uploadingRef.current = false;
      window.removeEventListener("beforeunload", preventUnload);
      if (blocker.state === "blocked") blocker.reset();
    }
  }, [stage.kind, blocker]);

  useEffect(
    () => () => {
      operationRef.current?.abort();
      cancelRef.current?.();
      window.removeEventListener("beforeunload", preventUnload);
    },
    [],
  );

  function cancelPreparation() {
    operationRef.current?.abort();
    cancelRef.current?.();
    cancelRef.current = null;
    operationRef.current = null;
  }

  function close() {
    if (uploadingRef.current) return;
    cancelPreparation();
    onClose();
  }
  const ids = { title: useId(), desc: useId(), tags: useId() };

  const blockedAnon = isAnon && !inspect.scrubSupported;
  const scrubUnavailable = mode === "scrub" && !inspect.scrubSupported;
  const canSubmit =
    stage.kind === "form" &&
    !blockedAnon &&
    !scrubUnavailable &&
    title.trim().length > 0 &&
    (!isAnon || !!token);

  async function submit() {
    if (operationRef.current || uploadingRef.current) return;
    setError(null);
    const operation = new AbortController();
    operationRef.current = operation;
    const options = buildPrepareOptions(mode, strip, anonymize, prefix);
    try {
      const scrubber = deps.scrubber ?? getScrubberClient();
      setStage({ kind: "working", label: "Preparing", percent: 0 });
      const task = scrubber.prepare(file, options, (phase, percent) => {
        if (!operation.signal.aborted) setStage({ kind: "working", label: PHASE_LABEL[phase], percent });
      });
      cancelRef.current = task.cancel;
      const prepared = await task.promise;
      if (operation.signal.aborted) return;
      cancelRef.current = null;
      if (prepared.compressedBytes > limits.maxCompressedBytes) {
        throw new Error(
          `${messageForCode("FILE_TOO_LARGE")} (${formatBytes(prepared.compressedBytes)} > ${formatBytes(limits.maxCompressedBytes)})`,
        );
      }
      uploadingRef.current = true;
      window.addEventListener("beforeunload", preventUnload);
      setStage({ kind: "uploading" });
      const result = await uploadPrepared(client, {
        prepared,
        title: title.trim(),
        description: description.trim(),
        tags: parseTags(tags),
        turnstileToken: isAnon ? token : null,
        signal: operation.signal,
      });
      if (operation.signal.aborted) return;
      operationRef.current = null;
      setStage({ kind: "done", result });
    } catch (e) {
      if (operation.signal.aborted) return;
      operationRef.current = null;
      cancelRef.current = null;
      setStage({ kind: "form" });
      setError(errorMessage(e));
      if (isAnon) setToken(null);
    }
  }

  if (stage.kind === "done") {
    const r = stage.result;
    return (
      <Modal title="Uploaded" onClose={onClose} testId="upload-done">
        <div className="space-y-3">
          {r.shareUrl && (
            <CopyField
              label="Share link (anyone with the link can view)"
              value={r.shareUrl}
              testId="share-url"
            />
          )}
          {!isAnon && (
            <p className="text-sm">
              Your trace is <strong>{r.trace.visibility === "private" ? "private" : "shared by link"}</strong>
              .{" "}
              <Link to={`/t/${r.trace.id}`} className="text-teal-800 underline" data-testid="view-link">
                Open it
              </Link>{" "}
              or manage it from the{" "}
              <Link to="/dashboard" className="text-teal-800 underline">
                dashboard
              </Link>
              .
            </p>
          )}
          {r.anonDeleteToken && (
            <>
              <Notice tone="warn">
                <strong>Save this delete token now.</strong> It is shown only once and is the only way to
                delete this anonymous upload before it expires in {limits.retentionDays} days.
              </Notice>
              <CopyField label="Delete token" value={r.anonDeleteToken} testId="delete-token" />
            </>
          )}
          <div className="flex justify-end">
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title="Upload & share"
      onClose={close}
      closeDisabled={stage.kind === "uploading"}
      testId="scrub-modal"
    >
      <div className="space-y-4">
        <InspectSummary result={inspect} />

        {blockedAnon ? (
          <Notice tone="warn">
            <p data-testid="upgrade-prompt">
              Anonymous uploads are always privacy-scrubbed, and scrubbing needs a trace recorded with{" "}
              <strong>VizTracer ≥ 2.0.0</strong> (without legacy <code>file_info</code>). Upgrade with{" "}
              <code>pip install -U viztracer</code> and re-record — or sign in to upload this trace privately
              as-is.
            </p>
            <div className="mt-2">
              <SignInButtons callbackURL="/" />
            </div>
          </Notice>
        ) : (
          <fieldset className="space-y-2">
            <legend className="mb-1 text-sm font-medium">Privacy</legend>
            {!isAnon && (
              <div className="flex flex-col gap-1 text-sm">
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="mode"
                    checked={mode === "unmodified"}
                    onChange={() => setMode("unmodified")}
                    data-testid="mode-unmodified"
                  />
                  Upload unmodified (private by default — only you can view it)
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="mode"
                    checked={mode === "scrub"}
                    disabled={!inspect.scrubSupported}
                    onChange={() => setMode("scrub")}
                    data-testid="mode-scrub"
                  />
                  Scrub before upload{!inspect.scrubSupported && " (requires VizTracer ≥ 2.0.0)"}
                </label>
              </div>
            )}
            {mode === "scrub" && (
              <div className="space-y-2 rounded-md bg-slate-50 p-3 text-sm">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={strip}
                    onChange={(e) => setStrip(e.currentTarget.checked)}
                    data-testid="strip-source"
                  />
                  Strip embedded Python source code
                </label>
                {prefix ? (
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={anonymize}
                      onChange={(e) => setAnonymize(e.currentTarget.checked)}
                      data-testid="anonymize-paths"
                    />
                    <span>
                      Anonymize paths: <code className="break-all">{prefix}</code> →{" "}
                      <code>{ANONYMIZED_PREFIX}</code>
                    </span>
                  </label>
                ) : (
                  <p className="text-slate-500">No common path prefix detected.</p>
                )}
                {isAnon && !strip && inspect.hasSourceCode && (
                  <Notice tone="warn">
                    Anyone with the link will be able to read the embedded source code.
                  </Notice>
                )}
              </div>
            )}
            <p className="text-xs text-slate-500">
              Scrubbing rewrites structured VizTracer fields only (event names, file table, function table).
              It cannot find secrets or paths printed into free-form strings such as <code>print</code>
              /logging output or function arguments (
              {inspect.sensitiveCounts.print + inspect.sensitiveCounts.logging} print/log events,{" "}
              {inspect.sensitiveCounts.funcArgs} with arguments). All processing happens in your browser.
            </p>
          </fieldset>
        )}

        {!blockedAnon && (
          <div className="grid gap-3">
            <div>
              <label htmlFor={ids.title} className="block text-sm font-medium">
                Title
              </label>
              <input
                id={ids.title}
                value={title}
                maxLength={120}
                onChange={(e) => setTitle(e.currentTarget.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1 text-sm"
              />
            </div>
            <div>
              <label htmlFor={ids.desc} className="block text-sm font-medium">
                Description (optional)
              </label>
              <textarea
                id={ids.desc}
                value={description}
                maxLength={500}
                rows={2}
                onChange={(e) => setDescription(e.currentTarget.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1 text-sm"
              />
            </div>
            {!isAnon && (
              <div>
                <label htmlFor={ids.tags} className="block text-sm font-medium">
                  Tags (comma-separated, optional)
                </label>
                <input
                  id={ids.tags}
                  value={tags}
                  onChange={(e) => setTags(e.currentTarget.value)}
                  className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1 text-sm"
                />
              </div>
            )}
            {isAnon && (
              <div className="space-y-2">
                <Notice>
                  Anonymous uploads are <strong>unlisted links</strong>: anyone with the link can view the
                  trace for {limits.retentionDays} days. Max {formatBytes(limits.maxCompressedBytes)}{" "}
                  compressed, {limits.maxUploadsPerDay} uploads per day.
                </Notice>
                <Turnstile onToken={setToken} />
              </div>
            )}
          </div>
        )}

        {stage.kind === "working" && <Progress label={stage.label} percent={stage.percent} />}
        {stage.kind === "uploading" && (
          <>
            <Progress label="Uploading" percent={null} />
            <p className="text-sm text-slate-600">Please stay on this page until the upload finishes.</p>
          </>
        )}
        <ErrorText>{error}</ErrorText>

        <div className="flex justify-end gap-2">
          {stage.kind === "working" && (
            <Button
              variant="secondary"
              onClick={() => {
                if (uploadingRef.current) return;
                cancelPreparation();
                setStage({ kind: "form" });
              }}
            >
              Cancel
            </Button>
          )}
          <Button variant="secondary" onClick={close} disabled={stage.kind === "uploading"}>
            Close
          </Button>
          {!blockedAnon && (
            <Button disabled={!canSubmit} onClick={() => void submit()} data-testid="scrub-confirm">
              {mode === "scrub" ? "Scrub & upload" : "Upload"}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

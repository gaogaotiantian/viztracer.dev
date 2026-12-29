import {
  type ApiClient,
  ApiClientError,
  type InspectResult,
  type MeResponse,
  TIER_LIMITS,
  type UploadResponse,
} from "@vt/contracts";
import { type ComponentType, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useBlocker, useNavigate } from "react-router";
import { api as defaultApi, errorMessage } from "../lib/api";
import { formatBytes } from "../lib/format";
import { buildPrepareOptions, DEFAULT_PRIVACY_OPTIONS, type PrivacyOptions } from "../lib/prepare";
import {
  getScrubberClient,
  type ScrubberClient,
  ScrubberClientError,
  ScrubberWorkerError,
  type ScrubPhase,
} from "../lib/scrubberClient";
import { defaultTitle, uploadPrepared } from "../lib/upload";
import { Dropzone } from "./Dropzone";
import { PrivacySettings } from "./PrivacySettings";
import { TurnstileWidget, type TurnstileWidgetProps } from "./TurnstileWidget";
import { UploadProgress } from "./UploadProgress";
import { Button, CopyField, ErrorText, LinkButton, Notice, SectionTitle } from "./ui";

export interface UploadPanelDeps {
  scrubber?: ScrubberClient;
  api?: ApiClient;
  Turnstile?: ComponentType<TurnstileWidgetProps>;
}

type Stage =
  | { kind: "idle" }
  | { kind: "working"; label: string; percent: number | null }
  | { kind: "uploading" }
  | { kind: "done"; result: UploadResponse; anonymized: boolean; tokenSaved: boolean }
  | {
      kind: "error";
      message: string;
      unsupported: boolean;
      retryable: boolean;
      signIn?: boolean;
      reload?: boolean;
    };

const VERIFYING = "Verifying…";

const PHASE_LABEL: Record<ScrubPhase, string> = {
  decompressing: "Decompressing",
  scanning: "Checking trace",
  rewriting: "Scrubbing",
  compressing: "Compressing",
  hashing: "Finishing up",
};

function preventUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = "";
}

/** The delete token exists only on this page, so leaving before it is copied needs an explicit yes. */
export function confirmTokenLoss(): boolean {
  return window.confirm(
    "You haven't copied the delete token. Without it you can't delete this upload before it expires. Leave anyway?",
  );
}

export function UploadPanel({
  file,
  me,
  sessionFailed = false,
  onRetrySession,
  options,
  onOptionsChange,
  onFile,
  onReset,
  onView,
  onSignIn,
  onUploadingChange,
  onUnsavedTokenChange,
  deps = {},
}: {
  file: File | null;
  me: MeResponse | null;
  /** The account request failed. Uploading waits until a retry succeeds. */
  sessionFailed?: boolean;
  onRetrySession?(): Promise<void>;
  options: PrivacyOptions;
  onOptionsChange(options: PrivacyOptions): void;
  onFile(file: File): void;
  onReset(): void;
  onView(file: File): void;
  onSignIn(): void;
  onUploadingChange?(uploading: boolean): void;
  onUnsavedTokenChange?(unsaved: boolean): void;
  deps?: UploadPanelDeps;
}) {
  const client = deps.api ?? defaultApi;
  const Turnstile = deps.Turnstile ?? TurnstileWidget;
  const navigate = useNavigate();
  const anonymous = !me?.user;
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [widgetKey, setWidgetKey] = useState(0);
  const startedFile = useRef<File | null>(null);
  const operationRef = useRef<AbortController | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const uploadingRef = useRef(false);
  const tokenRef = useRef<string | null>(null);
  const verificationError = useRef<string | null>(null);
  const verification = useRef<{ resolve(token: string): void; reject(error: Error): void } | null>(null);
  const unsavedTokenRef = useRef(false);
  const unsavedToken =
    stage.kind === "done" && anonymous && Boolean(stage.result.anonDeleteToken) && !stage.tokenSaved;
  unsavedTokenRef.current = unsavedToken;
  const blocker = useBlocker(
    useCallback(() => uploadingRef.current || (unsavedTokenRef.current && !confirmTokenLoss()), []),
  );
  const [retryingSession, setRetryingSession] = useState(false);
  const offline = file !== null && me === null && sessionFailed;
  const stageView = useRef<HTMLDivElement>(null);
  const screen = offline ? "offline" : stage.kind;
  const previousScreen = useRef(screen);

  const cancelOperation = useCallback(() => {
    const operation = operationRef.current;
    operationRef.current = null;
    operation?.abort();
    cancelRef.current?.();
    cancelRef.current = null;
    verification.current?.reject(new Error("Cancelled"));
    verification.current = null;
    uploadingRef.current = false;
    window.removeEventListener("beforeunload", preventUnload);
  }, []);

  useEffect(() => {
    return () => {
      startedFile.current = null;
      cancelOperation();
    };
  }, [cancelOperation]);
  useEffect(() => {
    if (blocker.state === "blocked") blocker.reset();
  }, [blocker]);
  useEffect(() => {
    onUploadingChange?.(stage.kind === "uploading");
    return () => onUploadingChange?.(false);
  }, [stage.kind, onUploadingChange]);

  useEffect(() => {
    onUnsavedTokenChange?.(unsavedToken);
    if (!unsavedToken) return;
    const warn = (event: BeforeUnloadEvent) => preventUnload(event);
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      onUnsavedTokenChange?.(false);
    };
  }, [unsavedToken, onUnsavedTokenChange]);
  // When a stage change removed the focused control, move focus to what replaced it.
  useLayoutEffect(() => {
    if (previousScreen.current === screen) return;
    previousScreen.current = screen;
    if (document.activeElement !== document.body) return;
    if (screen === "working" || screen === "uploading") return;
    const target =
      screen === "idle"
        ? stageView.current?.querySelector<HTMLElement>("input[type=file]")
        : stageView.current;
    target?.focus({ preventScroll: true });
  }, [screen]);

  const acceptToken = useCallback((token: string | null) => {
    tokenRef.current = token;
    if (token) {
      verificationError.current = null;
      verification.current?.resolve(token);
      verification.current = null;
    }
  }, []);
  const rejectVerification = useCallback((message: string) => {
    verificationError.current = message;
    verification.current?.reject(new Error(message));
    verification.current = null;
  }, []);

  const start = useCallback(
    async (target: File, choices: PrivacyOptions) => {
      if (!me || uploadingRef.current) return;
      cancelOperation();
      const operation = new AbortController();
      operationRef.current = operation;
      const isAnonymous = me.user === null;
      const privacy = isAnonymous ? DEFAULT_PRIVACY_OPTIONS : choices;
      const signInMessage = `Sign in for free to upload traces up to ${formatBytes(TIER_LIMITS.free.maxRawBytes)}.`;
      try {
        const scrubber = deps.scrubber ?? getScrubberClient();
        setStage({ kind: "working", label: "Checking trace", percent: 0 });
        const inspection = scrubber.inspect(
          target,
          (_phase, percent) => {
            if (!operation.signal.aborted) setStage({ kind: "working", label: "Checking trace", percent });
          },
          me.limits.maxRawBytes,
        );
        cancelRef.current = inspection.cancel;
        const inspect: InspectResult = await inspection.promise;
        if (operation.signal.aborted) return;
        cancelRef.current = null;
        if (!inspect.scrubSupported && privacy.mode === "scrub") {
          setStage({
            kind: "error",
            unsupported: true,
            retryable: false,
            message: isAnonymous
              ? "Anonymous uploads require a trace recorded with VizTracer ≥ 2.0.0 for scrubbing."
              : "Privacy scrubbing requires the VizTracer ≥ 2.0.0 trace format.",
          });
          return;
        }

        const prepareOptions = buildPrepareOptions(privacy.mode, privacy.stripSourceCode, privacy.anonymize);
        setStage({
          kind: "working",
          label: privacy.mode === "scrub" ? "Scrubbing" : "Compressing",
          percent: 0,
        });
        const preparation = scrubber.prepare(
          target,
          prepareOptions,
          (phase, percent) => {
            if (!operation.signal.aborted) setStage({ kind: "working", label: PHASE_LABEL[phase], percent });
          },
          me.limits.maxRawBytes,
        );
        cancelRef.current = preparation.cancel;
        const prepared = await preparation.promise;
        if (operation.signal.aborted) return;
        cancelRef.current = null;
        if (prepared.compressedBytes > me.limits.maxCompressedBytes) {
          const signIn = isAnonymous && prepared.compressedBytes <= TIER_LIMITS.free.maxCompressedBytes;
          setStage({
            kind: "error",
            unsupported: false,
            retryable: false,
            signIn,
            message: `This trace is ${formatBytes(prepared.compressedBytes)} after compression, over the ${formatBytes(me.limits.maxCompressedBytes)} compressed limit. ${signIn ? signInMessage : "Choose a smaller trace or reduce the data you record."}`,
          });
          return;
        }
        // Read the current token after preparation so an expired token is never submitted.
        let token: string | null = null;
        if (isAnonymous) {
          if (verificationError.current) throw new Error(verificationError.current);
          token = tokenRef.current;
          if (!token) {
            setStage({ kind: "working", label: VERIFYING, percent: null });
            token = await new Promise<string>((resolve, reject) => {
              verification.current = { resolve, reject };
            });
          }
        }
        if (operation.signal.aborted) return;
        uploadingRef.current = true;
        window.addEventListener("beforeunload", preventUnload);
        setStage({ kind: "uploading" });
        // Consume this token exactly once. A new widget is mounted when the attempt finishes.
        tokenRef.current = null;
        const result = await uploadPrepared(client, {
          prepared,
          title: defaultTitle(target.name),
          description: "",
          tags: [],
          turnstileToken: token,
          signal: operation.signal,
        });
        if (operation.signal.aborted) return;
        uploadingRef.current = false;
        window.removeEventListener("beforeunload", preventUnload);
        setStage({
          kind: "done",
          result,
          anonymized: prepareOptions.scrub && prepareOptions.anonymizePaths,
          tokenSaved: false,
        });
        if (!isAnonymous) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          if (!operation.signal.aborted) navigate(`/t/${result.trace.id}`);
        }
      } catch (error) {
        if (!operation.signal.aborted) {
          const retryable =
            error instanceof ApiClientError
              ? ["INTERNAL_ERROR", "CHECKSUM_MISMATCH", "TURNSTILE_FAILED"].includes(error.code)
              : !(error instanceof ScrubberClientError);
          const rawLimitExceeded =
            (error instanceof ScrubberClientError || error instanceof ApiClientError) &&
            error.code === "DECOMPRESSION_LIMIT_EXCEEDED";
          const rateLimited = error instanceof ApiClientError && error.code === "RATE_LIMITED";
          const shortTermLimit = rateLimited && error.details !== undefined && "scope" in error.details;
          const dailyLimit = rateLimited && !shortTermLimit;
          const signIn = isAnonymous && (rawLimitExceeded || dailyLimit);
          const network =
            error instanceof TypeError || (error instanceof Error && /network|fetch/i.test(error.message));
          let message = errorMessage(error);
          if (shortTermLimit) {
            message = "Too many uploads in a short time. Please wait a minute and try again.";
          } else if (dailyLimit) {
            message = isAnonymous
              ? `Anonymous uploads are limited to ${me.limits.maxUploadsPerDay} per day. Sign in for free to upload up to ${TIER_LIMITS.free.maxUploadsPerDay} traces a day.`
              : `You've used your ${me.limits.maxUploadsPerDay} uploads for today (resets at 00:00 UTC).`;
          } else if (error instanceof ApiClientError && error.code === "QUOTA_EXCEEDED") {
            const details = error.details;
            const used = details?.used;
            const max = details?.max;
            message = "You've reached a trace or storage limit. Delete some traces to upload more.";
            if (typeof used === "number" && typeof max === "number") {
              if (details?.limit === "traces") {
                const tier = me.user ? `the ${me.user.tier} tier` : "your tier";
                message = `You can keep up to ${max} traces on ${tier} (${used} / ${max} used). Delete some traces to upload more.`;
                if (me.user?.tier === "free") {
                  message += ` Pro keeps ${TIER_LIMITS.pro.maxStoredTraces}, and they never expire.`;
                }
              } else if (details?.limit === "storage") {
                message = `Storage limit reached (${formatBytes(used)} of ${formatBytes(max)} used). Delete some traces to upload more.`;
              }
            }
          } else if (network) {
            message = "Check your connection and try again.";
          } else if (signIn) {
            message = `${message} ${signInMessage}`;
          }
          setStage({
            kind: "error",
            message,
            unsupported: false,
            retryable,
            signIn,
            reload: error instanceof ScrubberWorkerError,
          });
        }
      } finally {
        if (operationRef.current === operation) {
          operationRef.current = null;
          cancelRef.current = null;
          verification.current = null;
          uploadingRef.current = false;
          window.removeEventListener("beforeunload", preventUnload);
          if (isAnonymous) {
            tokenRef.current = null;
            verificationError.current = null;
            setWidgetKey((key) => key + 1);
          }
        }
      }
    },
    [cancelOperation, client, deps.scrubber, me, navigate],
  );

  useEffect(() => {
    if (!file) {
      startedFile.current = null;
      return;
    }
    if (!me || startedFile.current === file) return;
    startedFile.current = file;
    void start(file, options);
  }, [file, me, options, start]);

  function reset() {
    if (uploadingRef.current || (unsavedToken && !confirmTokenLoss())) return;
    cancelOperation();
    tokenRef.current = null;
    verificationError.current = null;
    setWidgetKey((key) => key + 1);
    setStage({ kind: "idle" });
    onReset();
  }
  function retry(unmodified = false) {
    if (!file) return;
    const choices = unmodified ? { ...options, mode: "unmodified" as const } : options;
    if (unmodified) onOptionsChange(choices);
    tokenRef.current = null;
    verificationError.current = null;
    setWidgetKey((key) => key + 1);
    void start(file, choices);
  }

  const busy = stage.kind === "working" || stage.kind === "uploading";
  return (
    <div className="text-sm [&_input]:text-sm [&_label]:text-sm">
      <div ref={stageView} tabIndex={-1} className="px-4 pb-5 outline-none sm:px-6 sm:pb-6">
        {offline ? (
          <section className="space-y-4 px-1 py-2 sm:px-2">
            <SectionTitle>Couldn't start the upload</SectionTitle>
            <ErrorText>We couldn't reach the server. Check your connection and try again.</ErrorText>
            <div className="flex flex-wrap gap-3">
              <Button
                variant="secondary"
                aria-disabled={retryingSession}
                onClick={async () => {
                  if (retryingSession) return;
                  setRetryingSession(true);
                  await onRetrySession?.();
                  setRetryingSession(false);
                }}
              >
                {retryingSession ? "Trying again…" : "Try again"}
              </Button>
              <Button variant="ghost" onClick={reset}>
                Choose another file
              </Button>
            </div>
          </section>
        ) : stage.kind === "idle" ? (
          <Dropzone onFile={onFile} />
        ) : stage.kind === "working" || stage.kind === "uploading" ? (
          <div className="flex min-h-50 flex-col items-center justify-center gap-3 px-4 py-3">
            <UploadProgress
              label={stage.kind === "uploading" ? "Uploading" : stage.label}
              percent={stage.kind === "uploading" ? null : stage.percent}
            />
            <p className="max-w-full truncate text-sm text-slate-500">{file?.name}</p>
            {stage.kind === "working" && stage.label === VERIFYING && (
              <p className="text-center text-sm text-slate-700">
                Checking that you're not a robot. If a checkbox appears below, please tick it.
              </p>
            )}
            {stage.kind === "working" ? (
              <Button variant="secondary" onClick={reset}>
                Cancel
              </Button>
            ) : (
              <p className="text-sm text-slate-500">Please stay on this page until the upload finishes.</p>
            )}
          </div>
        ) : stage.kind === "done" ? (
          anonymous ? (
            <section className="space-y-4 px-1 py-2 sm:px-2" data-testid="upload-done">
              <UploadProgress label={stage.result.trace.title} percent={100} complete />
              {stage.result.shareUrl && (
                <CopyField
                  label="Share link — anyone with the link can view"
                  value={stage.result.shareUrl}
                  testId="share-url"
                />
              )}
              {stage.result.anonDeleteToken && (
                <>
                  <Notice tone="warn">
                    <strong>Save this delete token now — it is shown only once.</strong> It is the only way to
                    delete this anonymous upload before it expires.
                  </Notice>
                  <CopyField
                    label="Delete token"
                    value={stage.result.anonDeleteToken}
                    testId="delete-token"
                    onCopied={() =>
                      setStage((prev) => (prev.kind === "done" ? { ...prev, tokenSaved: true } : prev))
                    }
                  />
                </>
              )}
              {stage.anonymized && (
                <p className="break-words text-sm text-slate-500">
                  Project, library and home folders in recorded file paths were replaced with short names such
                  as <code>{"<project>/"}</code>
                </p>
              )}
              <div className="flex flex-wrap justify-end gap-3 pt-1">
                <Button variant="secondary" onClick={reset}>
                  Upload another trace
                </Button>
                {stage.result.shareUrl && (
                  <LinkButton
                    data-testid="view-link"
                    href={new URL(stage.result.shareUrl, window.location.origin).pathname}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    Open trace
                  </LinkButton>
                )}
              </div>
            </section>
          ) : (
            <div className="py-10">
              <UploadProgress label="Uploaded" percent={100} complete />
            </div>
          )
        ) : (
          <section className="space-y-4 px-1 py-2 sm:px-2">
            <div
              data-testid={stage.unsupported && anonymous ? "upgrade-prompt" : undefined}
              className="space-y-3"
            >
              <SectionTitle>
                {stage.unsupported ? "This trace needs a different upload option" : "Upload couldn't finish"}
              </SectionTitle>
              <ErrorText>{stage.message}</ErrorText>
              {stage.unsupported && (
                <p className="text-sm leading-relaxed text-slate-600">
                  Run{" "}
                  <code className="whitespace-nowrap rounded bg-slate-100 px-1.5 py-0.5">
                    pip install -U viztracer
                  </code>{" "}
                  and record a new trace.
                </p>
              )}
              {stage.unsupported && (
                <div className="flex flex-wrap gap-3">
                  {anonymous ? (
                    <Button onClick={onSignIn}>Sign in to upload it privately as-is</Button>
                  ) : (
                    <Button onClick={() => retry(true)}>Upload unmodified (private)</Button>
                  )}
                  <Button variant="secondary" onClick={() => file && onView(file)}>
                    View locally instead
                  </Button>
                </div>
              )}
            </div>
            <div className="flex flex-wrap gap-3">
              {stage.signIn && <Button onClick={onSignIn}>Sign in for free</Button>}
              {stage.reload && <Button onClick={() => window.location.reload()}>Reload page</Button>}
              {stage.retryable && (
                <Button variant="secondary" onClick={() => retry()}>
                  Try again
                </Button>
              )}
              <Button variant="ghost" onClick={reset}>
                Choose another file
              </Button>
            </div>
          </section>
        )}
      </div>
      {/* Mounted for the whole attempt: remounting would restart the challenge. */}
      {busy && me && anonymous && file && (
        <div
          className={`flex justify-center px-4 sm:px-6 ${stage.kind === "working" && stage.label === VERIFYING ? "pb-5" : ""}`}
        >
          <Turnstile
            key={widgetKey}
            onToken={acceptToken}
            onError={rejectVerification}
            appearance="interaction-only"
          />
        </div>
      )}
      <PrivacySettings
        options={options}
        onChange={onOptionsChange}
        anonymous={anonymous}
        disabled={busy || stage.kind === "done"}
      />
    </div>
  );
}

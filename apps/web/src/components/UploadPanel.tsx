import {
  type ApiClient,
  ApiClientError,
  type InspectResult,
  type MeResponse,
  TIER_LIMITS,
  type UploadResponse,
} from "@vt/contracts";
import { type ComponentType, useCallback, useEffect, useRef, useState } from "react";
import { useBlocker, useNavigate } from "react-router";
import { api as defaultApi, errorMessage } from "../lib/api";
import { formatBytes } from "../lib/format";
import { ANONYMIZED_PREFIX, buildPrepareOptions, type PrivacyOptions } from "../lib/prepare";
import {
  getScrubberClient,
  type ScrubberClient,
  ScrubberClientError,
  type ScrubPhase,
} from "../lib/scrubberClient";
import { defaultTitle, uploadPrepared } from "../lib/upload";
import { Dropzone } from "./Dropzone";
import { PrivacySettings } from "./PrivacySettings";
import { TurnstileWidget, type TurnstileWidgetProps } from "./TurnstileWidget";
import { UploadProgress } from "./UploadProgress";
import { Button, CopyField, ErrorText, Notice, SectionTitle } from "./ui";

export interface UploadPanelDeps {
  scrubber?: ScrubberClient;
  api?: ApiClient;
  Turnstile?: ComponentType<TurnstileWidgetProps>;
}

type Stage =
  | { kind: "idle" }
  | { kind: "working"; label: string; percent: number | null }
  | { kind: "uploading" }
  | { kind: "done"; result: UploadResponse; anonymizedPrefix: string | null }
  | { kind: "error"; message: string; unsupported: boolean; retryable: boolean; signIn?: boolean };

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

export function UploadPanel({
  file,
  me,
  options,
  onOptionsChange,
  onFile,
  onReset,
  onView,
  onSignIn,
  onUploadingChange,
  deps = {},
}: {
  file: File | null;
  me: MeResponse | null;
  options: PrivacyOptions;
  onOptionsChange(options: PrivacyOptions): void;
  onFile(file: File): void;
  onReset(): void;
  onView(file: File): void;
  onSignIn(): void;
  onUploadingChange?(uploading: boolean): void;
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
  const blocker = useBlocker(useCallback(() => uploadingRef.current, []));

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
      const privacyMode = isAnonymous ? "scrub" : choices.mode;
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
        if (!inspect.scrubSupported && privacyMode === "scrub") {
          setStage({
            kind: "error",
            unsupported: true,
            retryable: false,
            message:
              "Privacy scrubbing needs a trace recorded with VizTracer ≥ 2.0.0 (without legacy file_info).",
          });
          return;
        }

        const prepareOptions = buildPrepareOptions(
          privacyMode,
          choices.stripSourceCode,
          choices.anonymize,
          inspect.detectedPathPrefix,
        );
        setStage({
          kind: "working",
          label: privacyMode === "scrub" ? "Scrubbing" : "Compressing",
          percent: 0,
        });
        const preparation = scrubber.prepare(target, prepareOptions, (phase, percent) => {
          if (!operation.signal.aborted) setStage({ kind: "working", label: PHASE_LABEL[phase], percent });
        });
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
            setStage({ kind: "working", label: "Verifying…", percent: null });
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
          anonymizedPrefix: prepareOptions.scrub ? (prepareOptions.anonymizePathPrefix?.from ?? null) : null,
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
              } else if (details?.limit === "storage") {
                message = `Storage limit reached (${formatBytes(used)} of ${formatBytes(max)} used). Delete some traces to upload more.`;
              }
            }
          } else if (network) {
            message = "Check your connection and try again.";
          } else if (signIn) {
            message = `${message} ${signInMessage}`;
          }
          setStage({ kind: "error", message, unsupported: false, retryable, signIn });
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
    if (uploadingRef.current) return;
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
      <div className="px-4 pb-5 sm:px-6 sm:pb-6">
        {stage.kind === "idle" ? (
          <Dropzone onFile={onFile} />
        ) : stage.kind === "working" || stage.kind === "uploading" ? (
          <div className="flex min-h-50 flex-col items-center justify-center gap-3 px-4 py-3">
            <UploadProgress
              label={stage.kind === "uploading" ? "Uploading" : stage.label}
              percent={stage.kind === "uploading" ? null : stage.percent}
            />
            <p className="max-w-full truncate text-sm text-slate-500">{file?.name}</p>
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
                  />
                </>
              )}
              {stage.anonymizedPrefix && (
                <p className="break-words text-sm text-slate-500">
                  Paths under <code>{stage.anonymizedPrefix}</code> were replaced with{" "}
                  <code>{ANONYMIZED_PREFIX}</code>
                </p>
              )}
              <div className="flex flex-wrap justify-end gap-3 pt-1">
                <Button variant="secondary" onClick={reset}>
                  Upload another trace
                </Button>
                {stage.result.shareUrl && (
                  <Button
                    data-testid="view-link"
                    onClick={() =>
                      navigate(new URL(stage.result.shareUrl ?? "/", window.location.origin).pathname)
                    }
                  >
                    Open trace
                  </Button>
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
                  {anonymous
                    ? "Anonymous uploads must be scrubbed. "
                    : "Upgrade and re-record to scrub this trace, or upload it privately without changes. "}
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
      <PrivacySettings
        options={options}
        onChange={onOptionsChange}
        anonymous={anonymous}
        disabled={busy || stage.kind === "done"}
      />
      {stage.kind !== "done" && me && anonymous && file && (
        <div className="px-4 sm:px-6">
          <Turnstile
            key={widgetKey}
            onToken={acceptToken}
            onError={rejectVerification}
            appearance="interaction-only"
          />
        </div>
      )}
    </div>
  );
}

import type { InspectResult } from "@vt/contracts";
import { useEffect, useState } from "react";
import { Dropzone } from "../components/Dropzone";
import { InspectSummary } from "../components/InspectSummary";
import { ScrubModal } from "../components/ScrubModal";
import { SignInButtons } from "../components/SignInButtons";
import { Button, ErrorText, Notice, Progress } from "../components/ui";
import { LocalViewer } from "../components/ViewerIframe";
import { WasmWarningBanner } from "../components/WasmWarningBanner";
import { VIZTRACER_URL } from "../config";
import { errorMessage } from "../lib/api";
import { formatBytes } from "../lib/format";
import { getScrubberClient } from "../lib/scrubberClient";
import { useSession } from "../lib/session";

export function HomePage() {
  const { me } = useSession();
  const [file, setFile] = useState<File | null>(null);
  const [inspect, setInspect] = useState<InspectResult | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [viewing, setViewing] = useState(false);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    if (!file) return;
    setInspect(null);
    setInspectError(null);
    setViewing(false);
    setProgress(0);
    const task = getScrubberClient().inspect(file, (_phase, pct) => setProgress(pct));
    let live = true;
    task.promise
      .then((r) => live && setInspect(r))
      .catch((e: unknown) => live && setInspectError(errorMessage(e)))
      .finally(() => live && setProgress(null));
    return () => {
      live = false;
      task.cancel();
    };
  }, [file]);

  return (
    <>
      {file && viewing ? (
        <div className="flex h-[calc(100vh-7rem)] flex-col">
          <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-4 py-2 text-sm">
            <strong className="truncate">{file.name}</strong>
            <span className="text-slate-500">Processed locally in your browser — zero bytes uploaded.</span>
            <div className="ml-auto flex gap-2">
              <Button variant="secondary" onClick={() => setViewing(false)}>
                Back
              </Button>
              <Button
                disabled={!inspect || !me}
                onClick={() => setUploading(true)}
                data-testid="upload-button"
              >
                Upload &amp; Share
              </Button>
            </div>
          </div>
          {inspect?.wasmWarning && <WasmWarningBanner />}
          <div className="min-h-0 flex-1">
            <LocalViewer file={file} />
          </div>
        </div>
      ) : (
        <div className="mx-auto max-w-4xl space-y-8 px-4 py-10">
          <section className="space-y-3 text-center">
            <h1 className="text-3xl font-semibold tracking-tight">View &amp; share VizTracer reports</h1>
            <p className="text-slate-600">
              Open{" "}
              <a className="underline" href={VIZTRACER_URL}>
                VizTracer
              </a>{" "}
              traces in the Perfetto UI with the Python source panel — locally with zero uploads, or as a
              private or shareable link.
            </p>
          </section>

          <Dropzone onFile={setFile} />

          {file && (
            <section className="space-y-4 rounded-lg bg-white p-5 ring-1 ring-slate-200">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="truncate">{file.name}</strong>
                <span className="text-sm text-slate-500">{formatBytes(file.size)}</span>
              </div>
              {progress !== null && <Progress label="Inspecting locally…" percent={progress} />}
              {inspect && <InspectSummary result={inspect} />}
              {inspect?.wasmWarning && <WasmWarningBanner />}
              <ErrorText>{inspectError}</ErrorText>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => setViewing(true)} data-testid="inspect-button">
                  Inspect locally
                </Button>
                <Button
                  variant="secondary"
                  disabled={!inspect || !me}
                  onClick={() => setUploading(true)}
                  data-testid="upload-button"
                >
                  Upload &amp; Share
                </Button>
              </div>
              <p className="text-xs text-slate-500">
                "Inspect locally" processes the file entirely in your browser; nothing is sent to our servers.
              </p>
            </section>
          )}

          {me && !me.user && (
            <section id="sign-in" className="space-y-2 rounded-lg bg-white p-5 ring-1 ring-slate-200">
              <h2 className="font-semibold">Sign in for private traces & a dashboard</h2>
              <p className="text-sm text-slate-600">
                Free accounts: {formatBytes(me.limits.maxCompressedBytes)} per upload · up to 25 traces ·
                30-day retention. Without an account, uploads are scrubbed, link-shared, and expire after 7
                days.
              </p>
              <SignInButtons />
            </section>
          )}

          <Notice>
            Beta: traces from VizTracer ≥ 2.0.0 support privacy scrubbing. Older traces can be inspected
            locally or uploaded unmodified to a private account.
          </Notice>
        </div>
      )}
      {uploading && file && inspect && me && (
        <ScrubModal file={file} inspect={inspect} me={me} onClose={() => setUploading(false)} />
      )}
    </>
  );
}

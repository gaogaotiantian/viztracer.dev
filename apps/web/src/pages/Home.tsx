import { WASM_WARN_COMPRESSED_BYTES } from "@vt/contracts";
import { useEffect, useId, useRef, useState } from "react";
import { useLocation, useNavigate, useOutletContext } from "react-router";
import { Dropzone } from "../components/Dropzone";
import { LockIcon } from "../components/icons";
import type { LayoutContext } from "../components/Layout";
import { TRACE_CARD_FOOTER_ROW } from "../components/PrivacySettings";
import { confirmTokenLoss, UploadPanel } from "../components/UploadPanel";
import { Button, CARD, Segmented, textLink } from "../components/ui";
import { LocalViewer } from "../components/ViewerIframe";
import { ViewerToolbar } from "../components/ViewerToolbar";
import { WasmWarningBanner } from "../components/WasmWarningBanner";
import { VIZTRACER_URL } from "../config";
import { formatBytes } from "../lib/format";
import { DEFAULT_PRIVACY_OPTIONS } from "../lib/prepare";
import { useSession } from "../lib/session";

export const HOME_MODE_KEY = "vt-home-mode";
type Mode = "upload" | "view";

function savedMode(): Mode {
  try {
    return localStorage.getItem(HOME_MODE_KEY) === "view" ? "view" : "upload";
  } catch {
    return "upload";
  }
}

export function HomePage() {
  const { me, error, refresh } = useSession();
  const { openSignIn, setImmersive } = useOutletContext<LayoutContext>();
  const location = useLocation();
  const navigate = useNavigate();
  const [mode, setMode] = useState<Mode>(savedMode);
  const [options, setOptions] = useState(DEFAULT_PRIVACY_OPTIONS);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [localFile, setLocalFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [unsavedToken, setUnsavedToken] = useState(false);
  const backButton = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const wasViewing = useRef(false);
  const id = useId();
  const viewing = (location.state as { viewing?: boolean } | null)?.viewing === true && localFile !== null;

  function chooseMode(next: Mode) {
    if (next === mode) return;
    if (unsavedToken && !confirmTokenLoss()) return;
    setMode(next);
    setUploadFile(null);
    try {
      localStorage.setItem(HOME_MODE_KEY, next);
    } catch {
      // The current choice still works when browser storage is unavailable.
    }
  }
  function openLocally(file: File) {
    setLocalFile(file);
    chooseMode("view");
    navigate("/", { state: { viewing: true } });
  }
  // A file dropped beside the drop area would otherwise replace this page.
  useEffect(() => {
    function ignoreFile(event: DragEvent) {
      if (event.defaultPrevented || !event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "none";
    }
    window.addEventListener("dragover", ignoreFile);
    window.addEventListener("drop", ignoreFile);
    return () => {
      window.removeEventListener("dragover", ignoreFile);
      window.removeEventListener("drop", ignoreFile);
    };
  }, []);
  // The full-window viewer covers the page: keep the header and footer out of the tab order
  // and move focus into the toolbar. Closing it returns focus to the drop area.
  useEffect(() => {
    setImmersive(viewing);
    if (viewing) backButton.current?.focus();
    else if (wasViewing.current) card.current?.querySelector<HTMLElement>("input[type=file]")?.focus();
    wasViewing.current = viewing;
    return () => setImmersive(false);
  }, [viewing, setImmersive]);

  return (
    <>
      {viewing && localFile ? (
        <div className="fixed inset-0 z-50 flex h-dvh flex-col bg-white">
          <ViewerToolbar
            title={localFile.name}
            meta={`${formatBytes(localFile.size)} · Local only — nothing uploaded`}
          >
            <Button
              ref={backButton}
              variant="secondary"
              size="sm"
              onClick={() => navigate("/", { replace: true })}
            >
              Back
            </Button>
            <Button
              size="sm"
              data-testid="upload-button"
              onClick={() => {
                navigate("/", { replace: true });
                chooseMode("upload");
                setUploadFile(localFile);
                setLocalFile(null);
              }}
            >
              Upload &amp; share
            </Button>
          </ViewerToolbar>
          {localFile.size > WASM_WARN_COMPRESSED_BYTES && <WasmWarningBanner local />}
          <div className="min-h-0 flex-1">
            <LocalViewer file={localFile} />
          </div>
        </div>
      ) : (
        <div className="home-hero flex flex-1 flex-col justify-center px-4 py-8 sm:pt-8 sm:pb-40">
          <div className="mx-auto w-full max-w-4xl space-y-6">
            <section className="space-y-3 text-center">
              <h1 className="text-4xl font-semibold leading-tight tracking-tight text-slate-900 sm:text-5xl">
                View &amp; share VizTracer traces
              </h1>
              <p className="text-lg leading-relaxed text-slate-600">
                Open{" "}
                <a className={`${textLink} underline decoration-teal-800/30`} href={VIZTRACER_URL}>
                  VizTracer
                </a>{" "}
                traces in Perfetto with the Python source panel.
              </p>
            </section>
            <div ref={card} className={CARD} data-testid="trace-card">
              <div className="px-4 py-4 sm:px-6">
                <Segmented
                  role="tab"
                  label="Trace action"
                  idPrefix={id}
                  value={mode}
                  onChange={chooseMode}
                  disabled={uploading}
                  className="mx-auto w-fit"
                  options={[
                    { value: "upload", label: "Upload & share", testId: "mode-upload" },
                    { value: "view", label: "View locally", testId: "mode-view" },
                  ]}
                />
              </div>
              <div role="tabpanel" id={`${id}-panel-${mode}`} aria-labelledby={`${id}-${mode}`}>
                {mode === "upload" ? (
                  <UploadPanel
                    file={uploadFile}
                    me={me}
                    sessionFailed={error !== null}
                    onRetrySession={refresh}
                    options={options}
                    onOptionsChange={setOptions}
                    onFile={(file) => {
                      // Browser history must not reopen an earlier local view: leaving it would upload again.
                      setLocalFile(null);
                      setUploadFile(file);
                    }}
                    onReset={() => setUploadFile(null)}
                    onView={openLocally}
                    onSignIn={openSignIn}
                    onUploadingChange={setUploading}
                    onUnsavedTokenChange={setUnsavedToken}
                  />
                ) : (
                  <>
                    <div className="px-4 pb-5 sm:px-6 sm:pb-6">
                      <Dropzone onFile={openLocally} />
                    </div>
                    <div className="border-t border-slate-100">
                      <div className={TRACE_CARD_FOOTER_ROW}>
                        <LockIcon className="h-4 w-4 shrink-0 text-teal-700" />
                        <p className="leading-relaxed">Stays in your browser — nothing is uploaded.</p>
                      </div>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

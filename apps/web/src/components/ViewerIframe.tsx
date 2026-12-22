import { useEffect, useMemo, useRef, useState } from "react";
import { VIEWER_ORIGIN } from "../config";
import { createEmbedMessageHandler, hostedViewerSrc, VIEWER_SANDBOX } from "../lib/viewer";
import { ErrorText } from "./ui";

const FRAME_CLS = "h-full w-full border-0 bg-white";

/** Hosted trace view: sandboxed iframe at `${VIEWER_ORIGIN}/perfetto/#!/?url=/t/<ticket>` (+ allowlisted params). */
export function ViewerIframe({ viewUrl, title }: { viewUrl: string; title: string }) {
  const src = useMemo(() => {
    try {
      return hostedViewerSrc(viewUrl, VIEWER_ORIGIN, window.location.search);
    } catch {
      return null;
    }
  }, [viewUrl]);
  if (!src) return <ErrorText>Invalid viewer URL.</ErrorText>;
  return (
    <iframe
      key={src}
      title={`Trace viewer: ${title}`}
      src={src}
      sandbox={VIEWER_SANDBOX}
      referrerPolicy="no-referrer"
      allow="clipboard-write"
      className={FRAME_CLS}
      data-testid="viewer-iframe"
    />
  );
}

/** Local zero-upload view: cookie-less `${VIEWER_ORIGIN}/embed` bridge receiving the file via postMessage (§14.4). */
export function LocalViewer({ file }: { file: File }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<"waiting" | "opened" | "error">("waiting");
  useEffect(() => {
    setStatus("waiting");
    const handler = createEmbedMessageHandler({
      viewerOrigin: VIEWER_ORIGIN,
      getTarget: () => ref.current?.contentWindow ?? null,
      loadBuffer: () => file.arrayBuffer(),
      title: file.name,
      onOpened: () => setStatus("opened"),
      onError: () => setStatus("error"),
    });
    const listener = (ev: MessageEvent) => void handler(ev);
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [file]);
  return (
    <div className="relative h-full w-full">
      {status === "waiting" && (
        <div className="pointer-events-none absolute inset-x-0 top-2 text-center text-xs text-slate-500">
          Loading viewer…
        </div>
      )}
      {status === "error" && <ErrorText>Could not read the file.</ErrorText>}
      <iframe
        key={`${file.name}:${file.size}:${file.lastModified}`}
        ref={ref}
        title={`Local trace viewer: ${file.name}`}
        src={`${VIEWER_ORIGIN}/embed`}
        sandbox={VIEWER_SANDBOX}
        referrerPolicy="no-referrer"
        className={FRAME_CLS}
        data-testid="local-viewer-iframe"
      />
    </div>
  );
}

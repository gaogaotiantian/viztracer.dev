import { Notice } from "./ui";

export function WasmWarningBanner() {
  return (
    <Notice tone="warn">
      <strong>Large trace.</strong> Traces over ~60 MiB compressed (~500 MiB raw) may exceed the browser's
      WebAssembly memory. If the viewer fails to load, download the trace and open it locally with{" "}
      <code className="rounded bg-amber-100 px-1">vizviewer --use_external_processor trace.json.gz</code>.
    </Notice>
  );
}

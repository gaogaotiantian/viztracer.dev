import { Notice } from "./ui";

export function WasmWarningBanner({ local = false }: { local?: boolean }) {
  return (
    <Notice tone="warn">
      <strong>Large trace.</strong> This may exceed browser memory. If it fails to load,{" "}
      {local ? "open the file" : "download and open it"} with{" "}
      <code className="whitespace-nowrap rounded bg-amber-100 px-1">vizviewer --use_external_processor</code>.
    </Notice>
  );
}

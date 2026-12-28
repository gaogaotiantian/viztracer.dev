import { useId, useState } from "react";
import { UploadIcon } from "./icons";

export function Dropzone({ onFile }: { onFile(file: File): void }) {
  const [over, setOver] = useState(false);
  const [tooMany, setTooMany] = useState(false);
  const id = useId();
  return (
    <label
      htmlFor={id}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        setTooMany(e.dataTransfer.files.length > 1);
        if (e.dataTransfer.files.length > 1) return;
        const file = e.dataTransfer.files[0];
        if (file) onFile(file);
      }}
      className={`group flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-teal-600 sm:py-10 ${
        over
          ? "border-teal-600 bg-teal-50"
          : "border-teal-700/25 bg-slate-50/40 hover:border-teal-600 hover:bg-teal-50/60"
      }`}
    >
      <span className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-teal-50 text-teal-700 transition-colors group-hover:bg-teal-100">
        <UploadIcon className="h-6 w-6" />
      </span>
      <span className="text-lg font-semibold text-slate-900">Drop a VizTracer trace here</span>
      <span className="mt-2 text-sm text-slate-500">or click to browse · .json or .json.gz</span>
      {tooMany && (
        <span role="alert" className="mt-2 text-sm font-medium text-red-700">
          Only one trace can be opened at a time. Please drop a single file.
        </span>
      )}
      <input
        id={id}
        type="file"
        accept=".json,.gz,application/json,application/gzip"
        className="sr-only"
        data-testid="dropzone-input"
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          if (file) onFile(file);
          e.currentTarget.value = "";
        }}
      />
    </label>
  );
}

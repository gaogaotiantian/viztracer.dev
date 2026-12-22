import { useId, useState } from "react";

export function Dropzone({ onFile }: { onFile(file: File): void }) {
  const [over, setOver] = useState(false);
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
        const f = e.dataTransfer.files[0];
        if (f) onFile(f);
      }}
      className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-12 text-center transition ${
        over ? "border-teal-600 bg-teal-50" : "border-slate-300 bg-white hover:border-teal-500"
      }`}
    >
      <span className="text-lg font-medium">Drop a VizTracer trace here</span>
      <span className="mt-1 text-sm text-slate-600">
        <code>.json</code> or <code>.json.gz</code> — or click to choose a file
      </span>
      <input
        id={id}
        type="file"
        accept=".json,.gz,application/json,application/gzip"
        className="sr-only"
        data-testid="dropzone-input"
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          if (f) onFile(f);
          e.currentTarget.value = "";
        }}
      />
    </label>
  );
}

export function UploadProgress({
  label,
  percent,
  complete = false,
}: {
  label: string;
  percent: number | null;
  complete?: boolean;
}) {
  const value = percent === null ? null : Math.max(0, Math.min(100, percent));
  return (
    <div className="space-y-3 text-center" data-testid="upload-progress" role="status" aria-live="polite">
      <div
        className={`relative mx-auto h-16 w-16 ${complete ? "text-emerald-600" : "text-teal-700"}`}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={complete ? 100 : (value ?? undefined)}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 48 48"
          className={`h-full w-full ${value === null && !complete ? "animate-spin motion-reduce:animate-none" : "-rotate-90"}`}
        >
          <circle cx="24" cy="24" r="20" fill="none" stroke="currentColor" strokeWidth="3" opacity="0.12" />
          <circle
            cx="24"
            cy="24"
            r="20"
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray="125.664"
            strokeDashoffset={complete ? 0 : value === null ? 92 : 125.664 * (1 - value / 100)}
          />
        </svg>
        {complete ? (
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="absolute inset-0 m-auto h-7 w-7"
          >
            <path d="m5 12 4 4 10-10" />
          </svg>
        ) : value !== null ? (
          <span className="absolute inset-0 flex items-center justify-center text-sm font-medium">
            {Math.round(value)}%
          </span>
        ) : null}
      </div>
      <p className="text-sm font-semibold text-slate-900">{label}</p>
    </div>
  );
}

import { errorCodeOf, errorMessage } from "../lib/api";
import { SiteBrand } from "./SiteBrand";
import { Button, LinkButton, PageTitle } from "./ui";

/** A missing trace is final; any other failure may be temporary and gets a retry. */
export function TraceUnavailable({
  error,
  onRetry,
  backTo,
  backLabel,
}: {
  error: unknown;
  onRetry(): void;
  backTo: string;
  backLabel: string;
}) {
  const missing = errorCodeOf(error) === "NOT_FOUND";
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center justify-center px-4 py-16 text-center">
      <SiteBrand className="mb-6" />
      <PageTitle className="">{missing ? "Trace unavailable" : "Couldn't load this trace"}</PageTitle>
      <p className="mt-2 text-slate-600">{errorMessage(error)}</p>
      <div className="mt-6 flex flex-wrap justify-center gap-3">
        {!missing && <Button onClick={onRetry}>Try again</Button>}
        <LinkButton to={backTo} variant={missing ? "primary" : "secondary"}>
          {backLabel}
        </LinkButton>
      </div>
    </div>
  );
}

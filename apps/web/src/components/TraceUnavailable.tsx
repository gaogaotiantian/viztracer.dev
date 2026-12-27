import { SiteBrand } from "./SiteBrand";
import { LinkButton, PageTitle } from "./ui";

export function TraceUnavailable({
  error,
  backTo,
  backLabel,
}: {
  error: string;
  backTo: string;
  backLabel: string;
}) {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center justify-center px-4 py-16 text-center">
      <SiteBrand className="mb-6" />
      <PageTitle className="">Trace unavailable</PageTitle>
      <p className="mt-2 text-slate-600">{error}</p>
      <LinkButton to={backTo} className="mt-6">
        {backLabel}
      </LinkButton>
    </div>
  );
}

import { LinkButton, PageTitle } from "../components/ui";

export function NotFoundPage() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center justify-center px-4 py-16 text-center">
      <PageTitle className="">Page not found</PageTitle>
      <p className="mt-2 text-slate-600">
        The link may be wrong, or the trace may have expired or been removed.
      </p>
      <LinkButton to="/" className="mt-6">
        Back home
      </LinkButton>
    </div>
  );
}

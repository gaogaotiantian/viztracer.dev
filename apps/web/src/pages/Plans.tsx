import { TIER_LIMITS, type TierId } from "@vt/contracts";
import { useOutletContext } from "react-router";
import type { LayoutContext } from "../components/Layout";
import { Button, CARD, LinkButton, PageTitle } from "../components/ui";
import { formatBytes } from "../lib/format";
import { useSession } from "../lib/session";

const plans = [
  {
    id: "anonymous",
    name: "Anonymous",
    description: "Share a trace without signing in.",
    visibility: "Anyone with the link can view",
    scrubbing: "Privacy scrubbing required",
  },
  {
    id: "free",
    name: "Free account",
    description: "Keep traces private and manage them in your dashboard.",
    visibility: "Private by default, share by link",
    scrubbing: "Optional privacy scrubbing",
  },
] as const satisfies ReadonlyArray<{
  id: TierId;
  name: string;
  description: string;
  visibility: string;
  scrubbing: string;
}>;

export function PlansPage() {
  const { openSignIn } = useOutletContext<LayoutContext>();
  const { me } = useSession();
  return (
    <div className="mx-auto w-full max-w-7xl space-y-8 px-4 py-12 sm:py-16 lg:px-6">
      <header className="mx-auto max-w-2xl space-y-3 text-center">
        <PageTitle className="sm:text-3xl">Plans and limits</PageTitle>
        <p className="text-lg text-slate-600">
          Share for free, or sign in for larger uploads and private traces.
        </p>
      </header>
      <div className="flex flex-wrap justify-center gap-5">
        {plans.map(({ id, name, description, visibility, scrubbing }) => {
          const limits = TIER_LIMITS[id];
          return (
            <section
              key={id}
              className={`@container flex max-w-md min-w-0 flex-1 basis-72 flex-col overflow-hidden ${CARD}`}
            >
              <div
                className={`flex flex-col gap-2 p-6 sm:min-h-48 ${id === "free" ? "bg-teal-50" : "bg-slate-50"}`}
              >
                <h2 className="text-xl font-semibold tracking-tight">{name}</h2>
                <p className="mb-3 text-sm leading-relaxed text-slate-600">{description}</p>
                {id === "anonymous" ? (
                  !me?.user && (
                    <LinkButton className="mt-auto w-full" variant="secondary" to="/">
                      Try without an account
                    </LinkButton>
                  )
                ) : me?.user ? (
                  <LinkButton className="mt-auto w-full" to="/dashboard">
                    Go to dashboard
                  </LinkButton>
                ) : (
                  <Button className="mt-auto w-full" aria-haspopup="dialog" onClick={openSignIn}>
                    Sign in for free
                  </Button>
                )}
              </div>
              <div className="space-y-5 p-4 @xs:p-6">
                <dl className="grid grid-cols-3 gap-2 text-xs text-slate-600 @sm:text-sm">
                  <div>
                    <dt>Trace size</dt>
                    <dd className="mt-1 text-base font-semibold text-slate-900 @xs:text-lg @sm:text-2xl">
                      {formatBytes(limits.maxRawBytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>Uploads/day</dt>
                    <dd className="mt-1 text-base font-semibold text-slate-900 @xs:text-lg @sm:text-2xl">
                      {limits.maxUploadsPerDay}
                    </dd>
                  </div>
                  <div>
                    <dt>{import.meta.env.STAGING ? "Expiry" : "Retention"}</dt>
                    <dd className="mt-1 text-base font-semibold text-slate-900 @xs:text-lg @sm:text-2xl">
                      {limits.retentionDays} days
                    </dd>
                  </div>
                </dl>
                <ul className="list-disc space-y-3 border-t border-slate-200 pt-5 pl-5 text-sm text-slate-600 marker:text-teal-600">
                  <li>{visibility}</li>
                  <li>{scrubbing}</li>
                  <li>
                    {limits.maxStoredTraces === null
                      ? "Fixed expiry"
                      : `Up to ${limits.maxStoredTraces} traces · extendable expiry`}
                  </li>
                  <li>{formatBytes(limits.maxCompressedBytes)} compressed limit</li>
                </ul>
              </div>
            </section>
          );
        })}
      </div>
      <p className="mx-auto max-w-2xl text-center text-sm leading-relaxed text-slate-600">
        Trace size is measured before compression. We check both sizes before upload.
        <br />
        Local viewing has no upload limits.
      </p>
    </div>
  );
}

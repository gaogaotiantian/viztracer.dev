import { TIER_LIMITS } from "@vt/contracts";
import { CodeIcon, GitHubIcon, LinkIcon, ShieldIcon } from "../components/icons";
import { CARD, LinkButton, PageTitle, textLink } from "../components/ui";
import { REPO_URL } from "../config";
import { formatBytes } from "../lib/format";

const account = TIER_LIMITS.free;
const anonymous = TIER_LIMITS.anonymous;

export function AboutPage() {
  return (
    <div className="mx-auto w-full max-w-3xl space-y-10 px-4 py-12 sm:py-16">
      <header className="space-y-3">
        <p className="text-sm font-medium text-teal-700">A closer look</p>
        <PageTitle className="">How it works</PageTitle>
        <p className="max-w-2xl text-lg leading-relaxed text-slate-600">
          Upload a trace and share it with a link, or view it privately in your browser.
        </p>
        <LinkButton to="/">Upload &amp; share</LinkButton>
      </header>

      <section className="space-y-4">
        <h2 className="flex items-center gap-3 text-xl font-semibold">
          <LinkIcon className="h-6 w-6 text-teal-700" /> Share a link
        </h2>
        <p className="leading-relaxed text-slate-600">
          “Upload & share” is selected by default. Drop a trace and we check, scrub and upload it for you — no
          extra confirmation needed. Sign in to keep it private, or get a shareable link without an account.
          You can edit titles, descriptions and tags later from your dashboard.
        </p>
        <div className={`grid overflow-hidden sm:grid-cols-2 ${CARD}`}>
          <div className="space-y-3 border-b border-slate-200 p-6 sm:border-r sm:border-b-0">
            <h3 className="font-semibold">Account</h3>
            <ul className="space-y-2 text-sm leading-relaxed text-slate-600">
              <li>Private by default</li>
              <li>Dashboard · up to {account.maxStoredTraces} traces</li>
              <li>Optional privacy scrubbing</li>
              <li>
                Traces up to {formatBytes(account.maxRawBytes)} uncompressed
                <span className="block text-xs">
                  {formatBytes(account.maxCompressedBytes)} compressed limit
                </span>
              </li>
              <li>{account.retentionDays}-day retention</li>
            </ul>
          </div>
          <div className="space-y-3 bg-slate-50/60 p-6">
            <h3 className="font-semibold">Anonymous</h3>
            <ul className="space-y-2 text-sm leading-relaxed text-slate-600">
              <li>Link-shared: anyone with the link can view</li>
              <li>No account needed</li>
              <li>Privacy scrubbing required</li>
              <li>
                Traces up to {formatBytes(anonymous.maxRawBytes)} uncompressed
                <span className="block text-xs">
                  {formatBytes(anonymous.maxCompressedBytes)} compressed limit
                </span>
              </li>
              <li>{anonymous.retentionDays}-day expiry</li>
            </ul>
          </div>
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="flex items-center gap-3 text-xl font-semibold">
          <CodeIcon className="h-6 w-6 text-teal-700" /> View locally
        </h2>
        <p className="leading-relaxed text-slate-600">
          Choose the “View locally” tab, then drop a VizTracer trace to open it immediately in Perfetto, with
          the Python source panel. Your file never leaves the browser. No account or upload needed.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="flex items-center gap-3 text-xl font-semibold">
          <ShieldIcon className="h-6 w-6 text-teal-700" /> Privacy scrubbing
        </h2>
        <p className="leading-relaxed text-slate-600">
          Traces from VizTracer ≥ 2.0.0 are scrubbed in your browser before upload. By default, embedded
          source code is stripped and detected local paths are anonymized. Use “Change” under the drop area to
          review these options before choosing a file. print/logging output and function arguments are not
          scrubbed. Older traces can be viewed locally or uploaded unmodified to a private account.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="flex items-center gap-3 text-xl font-semibold">
          <GitHubIcon className="h-6 w-6 text-teal-700" /> Open source
        </h2>
        <p className="leading-relaxed text-slate-600">
          viztracer.dev is in beta and open source. Browse the code, report an issue, or contribute on{" "}
          <a href={REPO_URL} target="_blank" rel="noreferrer noopener" className={`${textLink} underline`}>
            GitHub
          </a>
          .
        </p>
      </section>
    </div>
  );
}

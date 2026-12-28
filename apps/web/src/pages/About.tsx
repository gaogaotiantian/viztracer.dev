import { Link } from "react-router";
import { CodeIcon, GitHubIcon, LinkIcon, ShieldIcon } from "../components/icons";
import { LinkButton, PageTitle, textLink } from "../components/ui";
import { REPO_URL } from "../config";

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
        <Link to="/plans" className={`inline-block text-sm font-medium ${textLink}`}>
          Compare plans and upload limits →
        </Link>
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
          Anonymous uploads require VizTracer ≥ 2.0.0. Your browser strips embedded source code and anonymizes
          detected local paths before upload. Sign in for free to change these settings. Print and log output,
          function arguments, return values, variables, exception messages and custom events are not scrubbed.
          Older traces can be viewed locally or uploaded unmodified to a private account.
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

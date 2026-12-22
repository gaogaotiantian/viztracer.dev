import type { ReactNode } from "react";
import { Navigate, useParams } from "react-router";
import { PageTitle } from "../components/ui";

const domain = () => window.location.hostname;

const PAGES: Record<string, { title: string; body: () => ReactNode }> = {
  terms: {
    title: "Terms of Service",
    body: () => (
      <>
        <p>
          viztracer.dev is a beta service for viewing and sharing VizTracer trace files. It is provided “as
          is”, without warranties, and may change or be discontinued. Do not rely on it as the only copy of
          any trace.
        </p>
        <p>
          You are responsible for what you upload and share. You must have the right to upload the content,
          and it must comply with the Acceptable Use Policy. Anonymous uploads expire after 7 days;
          free-account uploads expire after 30 days unless extended.
        </p>
        <p>
          We may remove content or suspend accounts that violate these terms or the Acceptable Use Policy.
        </p>
      </>
    ),
  },
  privacy: {
    title: "Privacy Policy",
    body: () => (
      <>
        <p>
          <strong>Local inspection never uploads.</strong> “Inspect locally” processes your file entirely in
          your browser; no bytes or telemetry about it are sent to us.
        </p>
        <p>
          <strong>Uploads.</strong> When you upload, we store the gzip-compressed trace in Cloudflare R2 and
          its metadata (title, description, tags, size, checksum, summary statistics) in Cloudflare D1.
          Scrubbing runs in your browser before upload and only rewrites structured VizTracer fields;
          free-form strings (prints, logs, arguments) are uploaded as-is.
        </p>
        <p>
          <strong>Accounts.</strong> Sign-in uses GitHub, Google or Microsoft OAuth. We keep your name, email
          and avatar URL. We do not store OAuth access or refresh tokens. A single session cookie,{" "}
          <code>__Host-vt_session</code>, is set on this site only and never on the viewer domain.
        </p>
        <p>
          <strong>Logs & backups.</strong> Cloudflare edge and Worker invocation logs record request URLs —
          including share links (<code>/s/…</code>) and short-lived viewer tickets (<code>/t/…</code>) — and
          are retained for about 7 days. Our own application logs redact tokens. Cloudflare D1 keeps
          point-in-time backups (“Time Travel”) for 30 days, so deleted metadata can persist in backups for up
          to 30 days. We use cookieless Cloudflare Web Analytics for aggregate page statistics and salted,
          daily-rotating IP-prefix hashes for abuse limits.
        </p>
        <p>
          <strong>Deletion.</strong> Deleting a trace removes the stored file immediately (with automatic
          retries) and scrubs its metadata; deleting your account deletes all of your traces, except content
          preserved under an active legal or abuse investigation.
        </p>
      </>
    ),
  },
  aup: {
    title: "Acceptable Use Policy",
    body: () => (
      <>
        <p>Upload only performance traces you have the right to share. Do not upload or share:</p>
        <ul className="list-disc pl-6">
          <li>malware, exploits, or files disguised as traces;</li>
          <li>illegal content, or content infringing others' rights;</li>
          <li>other people's personal data (doxxing), credentials, or secrets;</li>
          <li>spam, or content intended to abuse the service or its limits.</li>
        </ul>
        <p>Automated or bulk uploads that evade the limits are not allowed.</p>
      </>
    ),
  },
  dmca: {
    title: "DMCA & Abuse",
    body: () => (
      <>
        <p>
          Report abusive or infringing content with the “Report abuse” button on any shared trace, or email{" "}
          <strong>abuse@{domain()}</strong>. Include the share link and a description of the problem.
        </p>
        <p>
          For copyright notices under the DMCA, send the required elements (identification of the work, the
          infringing link, your contact information, a good-faith statement, and a statement under penalty of
          perjury with your signature) to our designated agent.
        </p>
        <p className="rounded bg-amber-50 p-2 text-amber-900">
          TODO (launch gate): designated DMCA agent name and registration number.
        </p>
      </>
    ),
  },
};

export function LegalPage() {
  const { page = "" } = useParams();
  const entry = PAGES[page];
  if (!entry) return <Navigate to="/legal/terms" replace />;
  return (
    <div className="mx-auto max-w-3xl space-y-3 px-4 py-6 text-sm leading-relaxed text-slate-800">
      <PageTitle>{entry.title}</PageTitle>
      {entry.body()}
    </div>
  );
}

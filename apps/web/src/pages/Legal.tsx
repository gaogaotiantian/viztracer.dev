import { SPONSORS_MIN_MONTHLY_CENTS } from "@vt/contracts";
import type { ReactNode } from "react";
import { Navigate, useParams } from "react-router";
import { PageTitle } from "../components/ui";
import { ABUSE_EMAIL } from "../config";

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
          and it must comply with the Acceptable Use Policy.{" "}
          {import.meta.env.STAGING
            ? "Staging data is separate from production. We may delete staging accounts and traces at any time without notice."
            : "Anonymous uploads expire after 7 days. Free-account uploads expire after 30 days unless extended."}
        </p>
        <p>
          <strong>Pro for sponsors.</strong> Pro is a complimentary perk for supporting VizTracer through
          GitHub Sponsors. To qualify, link the personal GitHub account you use to sponsor gaogaotiantian at $
          {SPONSORS_MIN_MONTHLY_CENTS / 100} USD per month or more. Private sponsorships qualify. One-time
          payments and organization sponsorships do not.
        </p>
        <p>
          <strong>Cancellation and refunds.</strong> Manage or cancel your sponsorship on GitHub. Deleting
          your viztracer.dev account does not cancel your sponsorship. We do not refund sponsorship payments
          except where required by law.
        </p>
        <p>
          <strong>When Pro ends.</strong> Your traces have no scheduled expiry while you have Pro. If your
          account returns to Free, existing Pro traces are set to expire 60 days after the change. Free limits
          apply to new uploads.
        </p>
        <p>
          We may remove content or suspend accounts that violate these terms or the Acceptable Use Policy. We
          may remove content that we believe infringes others’ rights and may suspend or terminate accounts of
          users who repeatedly do so.
        </p>
      </>
    ),
  },
  privacy: {
    title: "Privacy Policy",
    body: () => (
      <>
        <p>
          <strong>Local inspection never uploads.</strong> “View locally” processes your file entirely in your
          browser; no bytes or telemetry about it are sent to us.
        </p>
        <p>
          <strong>Uploads.</strong> When you upload, we store the gzip-compressed trace in Cloudflare R2 and
          its metadata (title, description, tags, size, checksum, summary statistics) in Cloudflare D1.
          Scrubbing runs in your browser before upload and only rewrites structured VizTracer fields; other
          text (print and log output, function arguments, return values, variables, exception messages and
          custom events) is uploaded as-is.
        </p>
        <p>
          <strong>Accounts.</strong> We offer sign-in through GitHub or Google OAuth. We keep your name, email
          and avatar URL. We do not store OAuth access or refresh tokens. A single session cookie,{" "}
          <code>__Host-vt_session</code>, is set on this site only and never on the viewer domain.
        </p>
        <p>
          <strong>GitHub Sponsors.</strong> To check eligibility for Pro, we receive sponsorship updates from
          GitHub and check active sponsorships, including private ones. We compare the sponsor’s numeric
          GitHub ID with linked accounts and check the sponsorship type and monthly amount. For a match that
          qualifies, we store the sponsorship ID, Pro status and verification dates with your account. We do
          not publish your sponsorship or store payment card details.
        </p>
        <p>
          <strong>Logs & backups.</strong> Our application logs are kept for about 7 days, with share links
          and viewer tickets removed. Cloudflare, which hosts the site, processes request details such as IP
          addresses and URLs to deliver and protect it. Cloudflare D1 keeps point-in-time backups (“Time
          Travel”) for 30 days, so deleted metadata can persist in backups for up to 30 days. We use salted,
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
    title: "Copyright & Abuse",
    body: () => (
      <>
        <p>
          To report content that infringes your copyright, or that is otherwise abusive or illegal, use the
          “Report abuse” button on the shared trace or email{" "}
          <a className="text-teal-800 underline" href={`mailto:${ABUSE_EMAIL}`}>
            {ABUSE_EMAIL}
          </a>
          .
        </p>
        <p>For copyright complaints, please include the following information.</p>
        <ul className="list-disc pl-6">
          <li>The share link or links</li>
          <li>The work you believe is infringed</li>
          <li>Your name and contact details</li>
          <li>
            A statement that you own the rights or are authorized to act for the owner and that you believe
            the use is unauthorized
          </li>
        </ul>
        <p>
          We review reports and remove or disable access to infringing content promptly. If your content was
          removed and you believe that was a mistake, email us at the same address and we will take another
          look.
        </p>
        <p>We may suspend or terminate accounts that repeatedly upload infringing content.</p>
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

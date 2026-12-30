import { ApiClientError, SPONSORS_MIN_MONTHLY_CENTS, SPONSORS_URL, type UserProfile } from "@vt/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { AccessTokens } from "../components/AccessTokens";
import {
  Button,
  Card,
  ErrorText,
  FIELD,
  Modal,
  Notice,
  PageTitle,
  SectionTitle,
  textLink,
} from "../components/ui";
import { ISSUES_URL } from "../config";
import { api, errorMessage } from "../lib/api";
import { connectGithub, GITHUB_LINK_PARAM } from "../lib/auth";
import { formatDate } from "../lib/format";
import { useSession } from "../lib/session";

export function SettingsPage() {
  const { me, refresh } = useSession();
  // Kept here, not in the sections below, because they are remounted when the account changes.
  const [accountChanged, setAccountChanged] = useState(false);
  const onAccountMismatch = useCallback(() => {
    setAccountChanged(true);
    void refresh();
  }, [refresh]);
  const user = me?.user;
  if (!user) return null;
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6">
      <PageTitle>Settings</PageTitle>
      <Card className="flex items-center gap-4">
        {user.image && (
          <img
            src={user.image}
            alt=""
            className="h-12 w-12 shrink-0 rounded-full"
            referrerPolicy="no-referrer"
          />
        )}
        <div className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
          <div className="font-medium">{user.name}</div>
          <div className="text-slate-600">{user.email}</div>
          <div className="text-xs text-slate-500">Status: {user.status}</div>
        </div>
      </Card>
      {accountChanged && (
        <Notice tone="warn">
          You signed in to a different account in another tab, so nothing was changed. Check the account shown
          above before continuing.
        </Notice>
      )}
      {/* These sections are keyed by account, so nothing typed or shown for one account carries over to another. */}
      <Plan key={`plan-${user.id}`} user={user} onChanged={refresh} onAccountMismatch={onAccountMismatch} />
      <AccessTokens
        key={`tokens-${user.id}`}
        userId={user.id}
        canCreate={user.status === "active"}
        onSessionChanged={refresh}
        onAccountMismatch={onAccountMismatch}
      />
      <DeleteAccount
        key={`delete-${user.id}`}
        userId={user.id}
        email={user.email}
        onAccountMismatch={onAccountMismatch}
      />
    </div>
  );
}

const PLAN_SOURCE: Record<NonNullable<UserProfile["tierSource"]>, string> = {
  github_sponsors: "through GitHub Sponsors",
  manual: "granted by viztracer.dev",
};

/** The account's plan, and the two steps to Pro: a connected GitHub account and a sponsorship (PLAN §14.7). */
function Plan({
  user,
  onChanged,
  onAccountMismatch,
}: {
  user: UserProfile;
  onChanged(): Promise<unknown>;
  onAccountMismatch(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiClientError && err.details?.reason === "account_mismatch") onAccountMismatch();
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const check = () =>
    run(async () => {
      const r = await api.refreshEntitlements();
      await onChanged();
      setResult(
        r.status === "unavailable"
          ? "Sponsorships can't be checked right now. Pro turns on by itself once they can."
          : r.tier === "pro"
            ? "Your sponsorship is confirmed. You're on Pro."
            : r.status === "throttled"
              ? "Sponsorships were checked a moment ago and yours wasn't found. Try again in a minute."
              : `No sponsorship of $${SPONSORS_MIN_MONTHLY_CENTS / 100} a month or more was found for your GitHub account. A new sponsorship can take a few minutes to appear.`,
      );
    });
  const connect = () => run(() => connectGithub(user.id, "/settings"));

  // Back from GitHub after "Connect GitHub": look for the sponsorship straight away, or say that linking failed.
  const [params, setParams] = useSearchParams();
  const outcome = params.get(GITHUB_LINK_PARAM);
  const handled = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per return from GitHub, guarded by `handled`
  useEffect(() => {
    if (outcome === null || handled.current) return;
    handled.current = true;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete(GITHUB_LINK_PARAM);
        next.delete("error");
        return next;
      },
      { replace: true },
    );
    if (outcome === "connected" && user.githubLinked && user.tier !== "pro") void check();
    else if (outcome === "failed") {
      setError(
        "GitHub could not be connected. That GitHub account may already belong to another viztracer.dev account.",
      );
    }
  }, [outcome]);

  return (
    <Card className="space-y-2" data-testid="plan">
      <SectionTitle>Plan</SectionTitle>
      <p className="text-sm">
        <strong>{user.tier === "pro" ? "Pro" : "Free"}</strong>
        {user.tier === "pro" && user.tierSource ? ` · ${PLAN_SOURCE[user.tierSource]}` : ""}
        {user.tier === "pro" && user.tierVerifiedAt !== null
          ? ` · last confirmed ${formatDate(user.tierVerifiedAt)}`
          : ""}
      </p>
      {user.tier === "pro" ? (
        <p className="text-sm text-slate-600">
          Your traces never expire while you are on Pro. If it ends, the account returns to Free and every
          trace is kept for another 60 days.
        </p>
      ) : (
        <p className="text-sm text-slate-600">
          <a href={SPONSORS_URL} target="_blank" rel="noopener noreferrer" className={textLink}>
            Sponsor VizTracer on GitHub
          </a>{" "}
          at ${SPONSORS_MIN_MONTHLY_CENTS / 100} a month or more from a personal account for complimentary Pro
          access.{" "}
          {user.githubLinked
            ? "Pro normally turns on within a few minutes of sponsoring. If it hasn't, check now."
            : "Connect the GitHub account you sponsor with so we can find the sponsorship."}
        </p>
      )}
      <Link className={textLink} to="/legal/terms">
        Sponsorship and refund terms
      </Link>
      {user.tier !== "pro" && (
        <div className="flex flex-wrap gap-2">
          {user.githubLinked ? (
            <Button variant="secondary" disabled={busy} onClick={() => void check()} data-testid="check-pro">
              I've sponsored — check now
            </Button>
          ) : (
            <Button variant="secondary" disabled={busy} onClick={() => void connect()}>
              Connect GitHub
            </Button>
          )}
        </div>
      )}
      <ErrorText>{error}</ErrorText>
      {result && (
        <p role="status" className="text-sm text-slate-700">
          {result}
        </p>
      )}
      {user.tier !== "pro" && user.githubLinked && (
        <p className="text-sm text-slate-600">
          Sponsored but still on Free?{" "}
          <a href={ISSUES_URL} target="_blank" rel="noopener noreferrer" className={textLink}>
            Open an issue on GitHub
          </a>
          . Issues are public, so leave out payment details.
        </p>
      )}
    </Card>
  );
}

function DeleteAccount({
  userId,
  email,
  onAccountMismatch,
}: {
  userId: string;
  email: string;
  onAccountMismatch(): void;
}) {
  const { refresh } = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  function closeDialog() {
    setOpen(false);
    setConfirm("");
    setError(null);
  }
  return (
    <>
      <Card className="space-y-2 ring-red-200">
        <SectionTitle>Delete account</SectionTitle>
        <p className="text-sm text-slate-600">
          Permanently deletes your account and all your traces. Shared links stop working immediately.
        </p>
        <Button variant="danger-outline" onClick={() => setOpen(true)} data-testid="delete-account">
          Delete account
        </Button>
      </Card>
      {open && (
        <Modal title="Delete your account?" onClose={closeDialog} closeDisabled={busy}>
          <form
            className="space-y-3 text-sm"
            onSubmit={async (e) => {
              e.preventDefault();
              if (confirm !== "delete" || busy) return;
              setBusy(true);
              setError(null);
              try {
                await api.deleteMe(userId);
                await refresh();
                navigate("/");
              } catch (err) {
                if (err instanceof ApiClientError && err.details?.reason === "account_mismatch") {
                  // Nothing was deleted: close the dialog and show who is signed in now.
                  closeDialog();
                  onAccountMismatch();
                  return;
                }
                setError(errorMessage(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            <p>
              This permanently deletes the account{" "}
              <strong className="[overflow-wrap:anywhere]">{email}</strong> and all its traces. Type{" "}
              <strong>delete</strong> to confirm. This cannot be undone.
            </p>
            <input
              value={confirm}
              onChange={(e) => setConfirm(e.currentTarget.value)}
              className={`w-full ${FIELD}`}
              aria-label="Type delete to confirm"
            />
            <ErrorText>{error}</ErrorText>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" disabled={busy} onClick={closeDialog}>
                Cancel
              </Button>
              <Button type="submit" variant="danger" disabled={confirm !== "delete" || busy}>
                Delete account
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}

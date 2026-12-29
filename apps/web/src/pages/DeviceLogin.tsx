import { ApiClientError, type ApiTokenScope, type UserProfile } from "@vt/contracts";
import { useCallback, useState } from "react";
import { Link } from "react-router";
import { Button, Card, ErrorText, FIELD, Notice, PageTitle, textLink } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { useSession } from "../lib/session";
import { usePageTitle } from "../lib/usePageTitle";

/** What each scope lets the CLI do, in the user's terms. Write implies read. */
const ACCESS: Record<ApiTokenScope, string> = {
  "traces:write": "Upload traces, and view, download, share, change and delete all your traces.",
  "traces:read": "View and download all your traces. It cannot upload, change or delete anything.",
};

type Step =
  | { at: "enter" }
  | { at: "review"; userCode: string; scope: ApiTokenScope }
  | { at: "approved" }
  | { at: "denied" };

/** CLI browser login (PLAN §14.6): the signed-in user types the code `vizcloud auth login` printed and approves it. */
export function DeviceLoginPage() {
  usePageTitle("Connect the VizTracer CLI");
  const { me, refresh } = useSession();
  // Kept here because the form below is remounted when the account changes.
  const [accountChanged, setAccountChanged] = useState(false);
  const onAccountMismatch = useCallback(() => {
    setAccountChanged(true);
    void refresh();
  }, [refresh]);
  const user = me?.user;
  if (!user) return null;
  return (
    <div className="mx-auto w-full max-w-xl space-y-6 px-4 py-6">
      <PageTitle>Connect the VizTracer CLI</PageTitle>
      {accountChanged && (
        <Notice tone="warn">
          You signed in to a different account in another tab, so nothing was approved. That code belongs to
          the other account; to connect the account shown below, run <code>vizcloud auth login</code> again
          and enter the new code.
        </Notice>
      )}
      {/* Keyed by account: a code entered or reviewed for one account never carries over to another. */}
      <DeviceLogin
        key={user.id}
        user={user}
        onAccountMismatch={onAccountMismatch}
        onCodeAccepted={() => setAccountChanged(false)}
      />
    </div>
  );
}

function DeviceLogin({
  user,
  onAccountMismatch,
  onCodeAccepted,
}: {
  user: UserProfile;
  onAccountMismatch(): void;
  onCodeAccepted(): void;
}) {
  const [step, setStep] = useState<Step>({ at: "enter" });
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      if (err instanceof ApiClientError && err.details?.reason === "account_mismatch") {
        onAccountMismatch();
      } else if (err instanceof ApiClientError && err.code === "NOT_FOUND") {
        setStep({ at: "enter" });
        setError("That code was not found or has expired. Run vizcloud auth login again to get a new one.");
      } else if (err instanceof ApiClientError && err.code === "QUOTA_EXCEEDED") {
        setError("You have the maximum number of access tokens. Delete one in Settings, then approve again.");
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  }

  const account = (
    <p className="text-sm text-slate-600">
      Signed in as <strong className="[overflow-wrap:anywhere]">{user.email}</strong>
    </p>
  );

  if (step.at === "approved") {
    return (
      <Card className="space-y-3" data-testid="device-approved">
        <h2 className="text-base font-semibold">Approved</h2>
        <p className="text-sm">
          Go back to your terminal. The CLI finishes signing in within a few seconds and should say it is
          signed in as <strong className="[overflow-wrap:anywhere]">{user.email}</strong>.
        </p>
        <p className="text-sm text-slate-600">
          You can remove its access at any time under{" "}
          <Link to="/settings" className={textLink}>
            Settings
          </Link>
          , Access tokens.
        </p>
      </Card>
    );
  }
  if (step.at === "denied") {
    return (
      <Card className="space-y-3" data-testid="device-denied">
        <h2 className="text-base font-semibold">Denied</h2>
        <p className="text-sm">Nothing was granted. You can close this page.</p>
      </Card>
    );
  }
  if (step.at === "review") {
    const { userCode, scope } = step;
    const body = { userId: user.id, userCode };
    return (
      <Card className="space-y-4" data-testid="device-review">
        {account}
        <div className="space-y-1 text-sm">
          <p className="font-medium">The VizTracer CLI on the computer showing this code wants to:</p>
          <p data-testid="device-access">{ACCESS[scope]}</p>
          <p className="text-slate-600">Access lasts 90 days unless you remove it sooner in Settings.</p>
        </div>
        <Notice tone="warn">
          Only approve if you just ran <code>vizcloud auth login</code> yourself. If someone sent you this
          code, approving gives them this access to your account.
        </Notice>
        {user.status !== "active" && (
          <Notice tone="warn">This account is suspended, so it cannot approve new access.</Notice>
        )}
        <ErrorText>{error}</ErrorText>
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api.denyDeviceCode(body);
                setStep({ at: "denied" });
              })
            }
          >
            Deny
          </Button>
          <Button
            disabled={busy || user.status !== "active"}
            data-testid="device-approve"
            onClick={() =>
              run(async () => {
                await api.approveDeviceCode(body);
                setStep({ at: "approved" });
              })
            }
          >
            Approve
          </Button>
        </div>
      </Card>
    );
  }
  return (
    <Card>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const res = await api.verifyDeviceCode({ userId: user.id, userCode: code });
            onCodeAccepted();
            if (res.status === "pending") setStep({ at: "review", userCode: code, scope: res.scope });
            else setStep({ at: res.status });
          });
        }}
      >
        {account}
        <label className="block space-y-1 text-sm">
          <span className="font-medium">Enter the code shown in your terminal</span>
          <input
            value={code}
            onChange={(e) => setCode(e.currentTarget.value)}
            className={`w-full font-mono uppercase tracking-widest ${FIELD}`}
            placeholder="ABCD-EFGH"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            aria-label="Code from your terminal"
          />
        </label>
        <ErrorText>{error}</ErrorText>
        <div className="flex justify-end">
          <Button type="submit" disabled={busy || code.trim() === ""}>
            Continue
          </Button>
        </div>
      </form>
    </Card>
  );
}

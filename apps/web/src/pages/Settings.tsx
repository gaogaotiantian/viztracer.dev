import { ApiClientError } from "@vt/contracts";
import { useCallback, useState } from "react";
import { useNavigate } from "react-router";
import { AccessTokens } from "../components/AccessTokens";
import { Button, Card, ErrorText, FIELD, Modal, Notice, PageTitle, SectionTitle } from "../components/ui";
import { api, errorMessage } from "../lib/api";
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
          <div className="text-xs text-slate-500">
            Tier: {user.tier} · Status: {user.status}
          </div>
        </div>
      </Card>
      {accountChanged && (
        <Notice tone="warn">
          You signed in to a different account in another tab, so nothing was changed. Check the account shown
          above before continuing.
        </Notice>
      )}
      {/* Both sections are keyed by account, so nothing typed or shown for one account carries over to another. */}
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

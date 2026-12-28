import { useCallback, useState } from "react";
import { useNavigate } from "react-router";
import { AccessTokens } from "../components/AccessTokens";
import { Button, Card, ErrorText, FIELD, Modal, Notice, PageTitle, SectionTitle } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { useSession } from "../lib/session";

export function SettingsPage() {
  const { me, refresh } = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Kept here, not in <AccessTokens>, because that component is remounted when the account changes.
  const [accountChanged, setAccountChanged] = useState(false);
  const onAccountMismatch = useCallback(() => {
    setAccountChanged(true);
    void refresh();
  }, [refresh]);
  function closeDialog() {
    setOpen(false);
    setConfirm("");
    setError(null);
  }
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
          You signed in to a different account in another tab. No access token was created or deleted for it
          from this page; check the account shown above before continuing.
        </Notice>
      )}
      <AccessTokens
        key={user.id}
        userId={user.id}
        canCreate={user.status === "active"}
        onSessionChanged={refresh}
        onAccountMismatch={onAccountMismatch}
      />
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
                await api.deleteMe();
                await refresh();
                navigate("/");
              } catch (err) {
                setError(errorMessage(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            <p>
              Type <strong>delete</strong> to confirm. This cannot be undone.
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
    </div>
  );
}

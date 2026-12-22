import { useState } from "react";
import { useNavigate } from "react-router";
import { Button, ErrorText, Modal, PageTitle } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { useSession } from "../lib/session";

export function SettingsPage() {
  const { me, refresh } = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const user = me?.user;
  if (!user) return null;
  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
      <PageTitle>Settings</PageTitle>
      <section className="flex items-center gap-4 rounded-lg bg-white p-4 ring-1 ring-slate-200">
        {user.image && (
          <img src={user.image} alt="" className="h-12 w-12 rounded-full" referrerPolicy="no-referrer" />
        )}
        <div className="text-sm">
          <div className="font-medium">{user.name}</div>
          <div className="text-slate-600">{user.email}</div>
          <div className="text-xs text-slate-500">
            Tier: {user.tier} · Status: {user.status}
          </div>
        </div>
      </section>
      <section className="space-y-2 rounded-lg bg-white p-4 ring-1 ring-red-200">
        <h2 className="font-semibold text-red-800">Delete account</h2>
        <p className="text-sm text-slate-600">
          Permanently deletes your account and all your traces. Shared links stop working immediately.
        </p>
        <Button variant="danger" onClick={() => setOpen(true)} data-testid="delete-account">
          Delete account…
        </Button>
      </section>
      {open && (
        <Modal title="Delete your account?" onClose={() => setOpen(false)}>
          <form
            className="space-y-3 text-sm"
            onSubmit={async (e) => {
              e.preventDefault();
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
              className="w-full rounded-md border border-slate-300 px-2 py-1"
              aria-label="Type delete to confirm"
            />
            <ErrorText>{error}</ErrorText>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)}>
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

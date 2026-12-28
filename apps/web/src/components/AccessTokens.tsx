import {
  API_TOKEN_DEFAULT_EXPIRY_DAYS,
  ApiClientError,
  type ApiTokenScope,
  type ApiTokenView,
  MAX_API_TOKENS_PER_USER,
} from "@vt/contracts";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../lib/api";
import { formatCountdown, formatDate } from "../lib/format";
import {
  Badge,
  Button,
  Card,
  CopyField,
  ErrorText,
  FIELD,
  Modal,
  Notice,
  SectionTitle,
  Segmented,
} from "./ui";

type Access = "read" | "write";

const SCOPES: Record<Access, ApiTokenScope[]> = {
  read: ["traces:read"],
  write: ["traces:read", "traces:write"],
};
const EXPIRY_DAYS = [30, 90, 365];

function accessLabel(scopes: ApiTokenScope[]): string {
  return scopes.includes("traces:write") ? "Read and write" : "Read only";
}

/** Settings section for Personal Access Tokens, which the VizTracer command line uses to sign in (PLAN §14.5). */
export function AccessTokens({
  canCreate,
  onSessionChanged,
}: {
  canCreate: boolean;
  /** Called when a token turns out not to belong to the current session (signed in as someone else in another tab). */
  onSessionChanged?: () => void;
}) {
  const [tokens, setTokens] = useState<ApiTokenView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<ApiTokenView | null>(null);

  const load = useCallback(async () => {
    try {
      setTokens((await api.listTokens()).items);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const now = Date.now();
  const atLimit = (tokens?.length ?? 0) >= MAX_API_TOKENS_PER_USER;
  return (
    <Card className="space-y-3">
      <SectionTitle>Access tokens</SectionTitle>
      <p className="text-sm text-slate-600">
        The VizTracer command line uses an access token to upload and download your traces. Treat a token like
        a password.
      </p>
      <ErrorText>{error}</ErrorText>
      {notice && <Notice>{notice}</Notice>}
      {tokens && tokens.length > 0 && (
        <ul className="divide-y divide-slate-200 text-sm" data-testid="token-list">
          {tokens.map((t) => {
            const expired = t.expiresAt <= now;
            return (
              <li key={t.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium [overflow-wrap:anywhere]">{t.name}</span>
                    <Badge tone="neutral">{accessLabel(t.scopes)}</Badge>
                    {expired && <Badge tone="bad">Expired</Badge>}
                  </div>
                  <div className="text-xs text-slate-500">
                    <span className="font-mono">vt_pat_…{t.tokenHint}</span> · Created{" "}
                    {formatDate(t.createdAt)} ·{" "}
                    {t.lastUsedAt === null ? "Never used" : `Last used ${formatDate(t.lastUsedAt)}`}
                    {!expired && ` · Expires ${formatCountdown(t.expiresAt, now)}`}
                  </div>
                </div>
                <Button
                  variant="danger-outline"
                  size="sm"
                  onClick={() => {
                    setNotice(null);
                    setDeleting(t);
                  }}
                >
                  Delete
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {tokens?.length === 0 && <p className="text-sm text-slate-500">No access tokens yet.</p>}
      {canCreate && (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            disabled={tokens === null || atLimit}
            onClick={() => {
              setNotice(null);
              setCreating(true);
            }}
            data-testid="new-token"
          >
            New token
          </Button>
          {atLimit && (
            <span className="text-sm text-slate-600">
              You have {MAX_API_TOKENS_PER_USER} tokens, the maximum. Delete one to create another.
            </span>
          )}
        </div>
      )}
      {creating && (
        <CreateTokenModal
          onCreated={() => void load()}
          onClose={() => {
            setCreating(false);
            void load();
          }}
        />
      )}
      {deleting && (
        <DeleteTokenModal
          token={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            void load();
          }}
          onMissing={() => {
            // 404: already deleted elsewhere, or this tab's session now belongs to another account. Either way nothing
            // was deleted here, so say only that and show the current session's account and tokens.
            setDeleting(null);
            setNotice("That token was not found, so nothing was deleted. It may already have been deleted.");
            onSessionChanged?.();
            void load();
          }}
        />
      )}
    </Card>
  );
}

function CreateTokenModal({ onClose, onCreated }: { onClose(): void; onCreated(): void }) {
  const [name, setName] = useState("");
  const [access, setAccess] = useState<Access>("write");
  const [days, setDays] = useState(API_TOKEN_DEFAULT_EXPIRY_DAYS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Held only in this dialog's state: closing the dialog discards the secret for good.
  const [secret, setSecret] = useState<string | null>(null);

  if (secret !== null) {
    return (
      // The secret cannot be shown again, so Escape and the close button are off: only "Done" dismisses it.
      <Modal title="Copy your access token" onClose={onClose} closeDisabled testId="token-created">
        <div className="space-y-3 text-sm">
          <Notice tone="warn">Copy this token now. It won't be shown again.</Notice>
          <CopyField label="Access token" value={secret} testId="token-secret" primary />
          <div className="flex justify-end">
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      </Modal>
    );
  }
  return (
    <Modal title="New access token" onClose={onClose} closeDisabled={busy} testId="token-create">
      <form
        className="space-y-4 text-sm"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || name.trim() === "") return;
          setBusy(true);
          setError(null);
          try {
            const res = await api.createToken({
              name: name.trim(),
              scopes: SCOPES[access],
              expiresInDays: days,
            });
            setSecret(res.secret);
            onCreated();
          } catch (err) {
            setError(
              err instanceof ApiClientError && err.code === "QUOTA_EXCEEDED"
                ? `You have ${MAX_API_TOKENS_PER_USER} tokens, the maximum. Delete one to create another.`
                : errorMessage(err),
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-slate-600">Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
            maxLength={64}
            placeholder="My laptop"
            className={`w-full ${FIELD}`}
            aria-label="Token name"
          />
        </label>
        <div className="space-y-1">
          <span className="block text-xs font-medium text-slate-600">Access</span>
          <Segmented<Access>
            role="radio"
            label="Access"
            value={access}
            onChange={setAccess}
            disabled={busy}
            options={[
              { value: "write", label: "Read and write", testId: "token-access-write" },
              { value: "read", label: "Read only", testId: "token-access-read" },
            ]}
          />
          <p className="text-xs text-slate-500">
            {access === "write"
              ? "Can upload, list and download your traces, change their details and sharing, and permanently delete them."
              : "Can list and download your traces. Cannot upload, change or delete anything."}
          </p>
        </div>
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-slate-600">Expires after</span>
          <select
            value={days}
            onChange={(e) => setDays(Number(e.currentTarget.value))}
            className={FIELD}
            aria-label="Expires after"
          >
            {EXPIRY_DAYS.map((d) => (
              <option key={d} value={d}>
                {d === 365 ? "1 year" : `${d} days`}
              </option>
            ))}
          </select>
        </label>
        <ErrorText>{error}</ErrorText>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || name.trim() === ""}>
            Create token
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function DeleteTokenModal({
  token,
  onClose,
  onDeleted,
  onMissing,
}: {
  token: ApiTokenView;
  onClose(): void;
  onDeleted(): void;
  onMissing(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="Delete this access token?" onClose={onClose} closeDisabled={busy} size="narrow">
      <div className="space-y-3 text-sm">
        <p>
          Anything using <strong className="[overflow-wrap:anywhere]">{token.name}</strong> will stop working
          immediately. This cannot be undone.
        </p>
        <ErrorText>{error}</ErrorText>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await api.deleteToken(token.id);
                onDeleted();
              } catch (err) {
                if (err instanceof ApiClientError && err.code === "NOT_FOUND") onMissing();
                else {
                  setError(errorMessage(err));
                  setBusy(false);
                }
              }
            }}
          >
            Delete token
          </Button>
        </div>
      </div>
    </Modal>
  );
}

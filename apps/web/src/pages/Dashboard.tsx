import type { ListTracesQueryInput, TraceItem } from "@vt/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { QuotaMeter } from "../components/QuotaMeter";
import { ShareModal, SourceShareWarning, useVisibilityChange } from "../components/ShareModal";
import { Badge, Button, ErrorText, Modal, PageTitle } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { formatBytes, formatCountdown, formatDate } from "../lib/format";
import { useSession } from "../lib/session";

type Sort = NonNullable<ListTracesQueryInput["sort"]>;

export function DashboardPage() {
  const { me, refresh } = useSession();
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("");
  const [visibility, setVisibility] = useState<"" | "private" | "unlisted_link">("");
  const [sort, setSort] = useState<Sort>("created_desc");
  const [items, setItems] = useState<TraceItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sharing, setSharing] = useState<TraceItem | null>(null);
  const [deleting, setDeleting] = useState<TraceItem | null>(null);
  const generation = useRef(0);

  function invalidate() {
    generation.current++;
    setCursor(null);
    setLoading(true);
  }

  const query = useCallback(
    (after?: string): ListTracesQueryInput => ({
      sort,
      ...(q.trim() ? { q: q.trim() } : {}),
      ...(tag.trim() ? { tag: tag.trim() } : {}),
      ...(visibility ? { visibility } : {}),
      ...(after ? { cursor: after } : {}),
    }),
    [q, tag, visibility, sort],
  );

  const load = useCallback(
    async (after?: string, requestGeneration = generation.current) => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.listTraces(query(after));
        if (requestGeneration !== generation.current) return;
        setItems((prev) => (after ? [...prev, ...res.items] : res.items));
        setCursor(res.nextCursor);
      } catch (e) {
        if (requestGeneration === generation.current) setError(errorMessage(e));
      } finally {
        if (requestGeneration === generation.current) setLoading(false);
      }
    },
    [query],
  );
  useEffect(() => {
    const requestGeneration = ++generation.current;
    setCursor(null);
    setLoading(true);
    const t = setTimeout(() => void load(undefined, requestGeneration), 250);
    return () => {
      clearTimeout(t);
      generation.current++;
    };
  }, [load]);

  const replace = (t: TraceItem) => setItems((prev) => prev.map((x) => (x.id === t.id ? t : x)));
  const vis = useVisibilityChange(api, replace);

  if (!me) return null;
  return (
    <div className="mx-auto max-w-6xl space-y-4 px-4 py-6">
      <PageTitle>Your traces</PageTitle>
      <QuotaMeter me={me} />
      <div className="flex flex-wrap gap-2 text-sm">
        <input
          placeholder="Search title or description"
          value={q}
          maxLength={100}
          onChange={(e) => {
            invalidate();
            setQ(e.currentTarget.value);
          }}
          className="min-w-48 flex-1 rounded-md border border-slate-300 px-2 py-1"
          aria-label="Search"
        />
        <input
          placeholder="Tag"
          value={tag}
          maxLength={24}
          onChange={(e) => {
            invalidate();
            setTag(e.currentTarget.value);
          }}
          className="w-32 rounded-md border border-slate-300 px-2 py-1"
          aria-label="Tag"
        />
        <select
          value={visibility}
          onChange={(e) => {
            invalidate();
            setVisibility(e.currentTarget.value as typeof visibility);
          }}
          className="rounded-md border border-slate-300 px-2 py-1"
          aria-label="Visibility"
        >
          <option value="">All</option>
          <option value="private">Private</option>
          <option value="unlisted_link">Link-shared</option>
        </select>
        <select
          value={sort}
          onChange={(e) => {
            invalidate();
            setSort(e.currentTarget.value as Sort);
          }}
          className="rounded-md border border-slate-300 px-2 py-1"
          aria-label="Sort"
        >
          <option value="created_desc">Newest</option>
          <option value="created_asc">Oldest</option>
          <option value="size_desc">Largest</option>
        </select>
        <Link to="/" className="self-center text-teal-800 hover:underline">
          + Upload
        </Link>
      </div>
      <ErrorText>{error ?? vis.error}</ErrorText>
      <div className="overflow-x-auto rounded-lg bg-white ring-1 ring-slate-200">
        <table className="w-full text-left text-sm" data-testid="trace-table">
          <thead className="bg-slate-50 text-xs uppercase text-slate-500">
            <tr>
              <th className="px-3 py-2">Title</th>
              <th className="px-3 py-2">Size</th>
              <th className="px-3 py-2">Visibility</th>
              <th className="px-3 py-2">Expires</th>
              <th className="px-3 py-2">Actions</th>
            </tr>
          </thead>
          <tbody>
            {items.map((t) => (
              <TraceRow
                key={t.id}
                trace={t}
                canExtend={me.limits.canExtendExpiry}
                onUpdated={replace}
                onVisibility={(v) => vis.request(t, v)}
                onShare={() => setSharing(t)}
                onDelete={() => setDeleting(t)}
              />
            ))}
            {items.length === 0 && !loading && (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-slate-500">
                  No traces yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {cursor && (
        <Button variant="secondary" disabled={loading} onClick={() => void load(cursor)}>
          Load more
        </Button>
      )}
      {vis.pendingWarning && <SourceShareWarning onConfirm={vis.confirm} onCancel={vis.cancel} />}
      {sharing && (
        <ShareModal
          trace={sharing}
          onClose={() => setSharing(null)}
          onUpdated={(t) => {
            replace(t);
            setSharing(t);
          }}
        />
      )}
      {deleting && (
        <Modal title="Delete trace?" onClose={() => setDeleting(null)}>
          <p className="mb-4 text-sm">This permanently deletes “{deleting.title}”.</p>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={async () => {
                const target = deleting;
                setDeleting(null);
                try {
                  await api.deleteTrace(target.id);
                  setItems((prev) => prev.filter((x) => x.id !== target.id));
                  await refresh();
                } catch (e) {
                  setError(errorMessage(e));
                }
              }}
            >
              Delete
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function TraceRow({
  trace,
  canExtend,
  onUpdated,
  onVisibility,
  onShare,
  onDelete,
}: {
  trace: TraceItem;
  canExtend: boolean;
  onUpdated(t: TraceItem): void;
  onVisibility(v: TraceItem["visibility"]): void;
  onShare(): void;
  onDelete(): void;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(trace.title);
  const [error, setError] = useState<string | null>(null);
  async function patch(body: Parameters<typeof api.patchTrace>[1]) {
    setError(null);
    try {
      onUpdated((await api.patchTrace(trace.id, body)).trace);
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  return (
    <tr className="border-t border-slate-100 align-top">
      <td className="px-3 py-2">
        {editing ? (
          <form
            className="flex gap-1"
            onSubmit={async (e) => {
              e.preventDefault();
              await patch({ title: title.trim() });
              setEditing(false);
            }}
          >
            <input
              value={title}
              maxLength={120}
              onChange={(e) => setTitle(e.currentTarget.value)}
              className="rounded border border-slate-300 px-1"
              aria-label="Title"
            />
            <Button type="submit" variant="secondary" disabled={!title.trim()}>
              Save
            </Button>
          </form>
        ) : (
          <div>
            <Link to={`/t/${trace.id}`} className="font-medium text-teal-800 hover:underline">
              {trace.title}
            </Link>
            <button
              type="button"
              className="ml-2 text-xs text-slate-500 hover:underline"
              onClick={() => setEditing(true)}
            >
              rename
            </button>
            <div className="mt-0.5 flex flex-wrap gap-1">
              {trace.hasSourceCode && <Badge tone="warn">source</Badge>}
              {trace.isScrubbed && <Badge tone="ok">scrubbed</Badge>}
              {trace.tags.map((tg) => (
                <Badge key={tg} tone="neutral">
                  {tg}
                </Badge>
              ))}
            </div>
            <div className="text-xs text-slate-500">{formatDate(trace.createdAt)}</div>
          </div>
        )}
        {error && <div className="text-xs text-red-700">{error}</div>}
      </td>
      <td className="px-3 py-2 whitespace-nowrap">{formatBytes(trace.compressedBytes)}</td>
      <td className="px-3 py-2">
        <select
          value={trace.visibility}
          onChange={(e) => onVisibility(e.currentTarget.value as TraceItem["visibility"])}
          className="rounded border border-slate-300 px-1 py-0.5"
          aria-label="Visibility"
        >
          <option value="private">Private</option>
          <option value="unlisted_link">Link</option>
        </select>
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        {formatCountdown(trace.expiresAt)}
        {canExtend && (
          <button
            type="button"
            className="ml-2 text-xs text-teal-800 hover:underline"
            onClick={() => void patch({ extendExpiry: true })}
          >
            extend
          </button>
        )}
      </td>
      <td className="px-3 py-2">
        <div className="flex gap-1">
          <Button variant="secondary" onClick={onShare}>
            Share
          </Button>
          <Button variant="ghost" onClick={onDelete}>
            Delete
          </Button>
        </div>
      </td>
    </tr>
  );
}

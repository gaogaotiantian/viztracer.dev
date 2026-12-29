import type { ListTracesQueryInput, MeResponse, PatchTraceRequest, TraceItem } from "@vt/contracts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { LinkIcon, PencilIcon, TrashIcon } from "../components/icons";
import { QuotaMeter } from "../components/QuotaMeter";
import { ShareModal, SourceShareWarning, useVisibilityChange } from "../components/ShareModal";
import {
  ActionButton,
  Badge,
  Button,
  CARD,
  ErrorText,
  FIELD,
  FIELD_SM,
  LinkButton,
  Modal,
  Notice,
  PageTitle,
  textLink,
} from "../components/ui";
import { api, errorCodeOf, errorMessage } from "../lib/api";
import { formatBytes, formatCountdown, formatDate } from "../lib/format";
import { useSession } from "../lib/session";
import { parseTags, tagsError } from "../lib/upload";
import { useOnReturn } from "../lib/useOnReturn";

type Sort = NonNullable<ListTracesQueryInput["sort"]>;

export function DashboardPage() {
  // Start over if another tab switched accounts, so nothing of the previous account stays on screen.
  return <TraceDashboard key={useSession().me?.user?.id} />;
}

function TraceDashboard() {
  const { me, refresh } = useSession();
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("");
  const [visibility, setVisibility] = useState<"" | "private" | "unlisted_link">("");
  const [sort, setSort] = useState<Sort>("created_desc");
  const [items, setItems] = useState<TraceItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [sharing, setSharing] = useState<TraceItem | null>(null);
  const [editing, setEditing] = useState<TraceItem | null>(null);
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

  const latest = useRef({ load, loading });
  latest.current = { load, loading };
  // A list requested before a change made here may not include it, so ask again.
  function reloadIfPending() {
    if (latest.current.loading) void latest.current.load(undefined, ++generation.current);
  }
  function replace(t: TraceItem) {
    setItems((prev) => prev.map((x) => (x.id === t.id ? t : x)));
    setSharing((prev) => (prev?.id === t.id ? t : prev));
    reloadIfPending();
  }
  function remove(t: TraceItem) {
    setItems((prev) => prev.filter((x) => x.id !== t.id));
    reloadIfPending();
    void refresh();
  }
  function onGone(t: TraceItem) {
    remove(t);
    setError(`“${t.title}” is no longer available.`);
  }
  const vis = useVisibilityChange(api, replace, onGone);
  // Another tab may have changed these rows, e.g. shared a trace that still says "Private" here.
  useOnReturn(() => {
    if (loading || items.length === 0 || sharing || editing || deleting || vis.pendingWarning) return;
    void refresh();
    void load(undefined, ++generation.current);
  });

  if (!me) return null;
  const filtered = Boolean(q.trim() || tag.trim() || visibility);
  const empty = !loading && !error && !filtered && items.length === 0;
  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 px-4 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PageTitle className="">Your traces</PageTitle>
        {!empty && <LinkButton to="/">Upload</LinkButton>}
      </div>
      {me.user?.status === "suspended" && (
        <Notice tone="warn">
          Your account is suspended. Uploads and changes are disabled, but you can still view, download and
          delete your traces.
        </Notice>
      )}
      {overFreeLimits(me) && (
        <Notice tone="warn">
          This account is over the Free limits, so new uploads are blocked and expiry can't be extended until
          it is back within them. Each trace expires on the date shown below; delete some to make room, or{" "}
          <Link to="/plans" className={textLink}>
            get Pro
          </Link>{" "}
          to keep them all.
        </Notice>
      )}
      <QuotaMeter me={me} />
      {!empty && (
        <div className="flex flex-wrap gap-2 text-sm">
          <input
            placeholder="Search title or description"
            value={q}
            maxLength={100}
            onChange={(e) => {
              invalidate();
              setQ(e.currentTarget.value);
            }}
            className={`min-w-48 flex-1 ${FIELD_SM}`}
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
            className={`w-32 ${FIELD_SM}`}
            aria-label="Tag"
          />
          <label className="flex items-center gap-2">
            Visibility
            <select
              value={visibility}
              onChange={(e) => {
                invalidate();
                setVisibility(e.currentTarget.value as typeof visibility);
              }}
              className={FIELD_SM}
              aria-label="Visibility"
            >
              <option value="">All</option>
              <option value="private">Private</option>
              <option value="unlisted_link">Link-shared</option>
            </select>
          </label>
          <select
            value={sort}
            onChange={(e) => {
              invalidate();
              setSort(e.currentTarget.value as Sort);
            }}
            className={FIELD_SM}
            aria-label="Sort"
          >
            <option value="created_desc">Newest</option>
            <option value="created_asc">Oldest</option>
            <option value="size_desc">Largest</option>
          </select>
        </div>
      )}
      <ErrorText>{error ?? vis.error}</ErrorText>
      {empty ? (
        <div className={`${CARD} space-y-3 px-3 py-10 text-center text-sm text-slate-500`}>
          <p>No traces yet.</p>
          <LinkButton to="/">Upload a trace</LinkButton>
        </div>
      ) : items.length === 0 && !loading && !error ? (
        <div className={`${CARD} space-y-3 px-3 py-6 text-center text-sm text-slate-500`}>
          <p>No traces match your filters.</p>
          <Button
            variant="secondary"
            onClick={() => {
              invalidate();
              setQ("");
              setTag("");
              setVisibility("");
            }}
          >
            Clear filters
          </Button>
        </div>
      ) : (
        <div className={`${CARD} overflow-hidden`}>
          {/* Below sm the table collapses into stacked cards: no sideways scrolling. */}
          <table className="block w-full text-left text-sm sm:table" data-testid="trace-table">
            <thead className="hidden bg-slate-50 text-xs uppercase text-slate-500 sm:table-header-group">
              <tr>
                <th className="px-3 py-2">Title</th>
                <th className="px-3 py-2">Size</th>
                <th className="px-3 py-2">Visibility</th>
                <th className="px-3 py-2">Expires</th>
                <th className="px-3 py-2">Actions</th>
              </tr>
            </thead>
            <tbody className="block sm:table-row-group">
              {items.map((t) => (
                <TraceRow
                  key={t.id}
                  trace={t}
                  canExtend={me.limits.canExtendExpiry}
                  onUpdated={replace}
                  onGone={() => onGone(t)}
                  onVisibility={(v) => {
                    setError(null);
                    vis.request(t, v);
                  }}
                  onEdit={() => setEditing(t)}
                  onShare={() => setSharing(t)}
                  onDelete={() => setDeleting(t)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {cursor && (
        <Button variant="secondary" disabled={loading} onClick={() => void load(cursor)}>
          Load more
        </Button>
      )}
      {vis.pendingWarning && <SourceShareWarning onConfirm={vis.confirm} onCancel={vis.cancel} />}
      {sharing && <ShareModal trace={sharing} onClose={() => setSharing(null)} onUpdated={replace} />}
      {editing && <EditTraceModal trace={editing} onUpdated={replace} onClose={() => setEditing(null)} />}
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
                setError(null);
                try {
                  await api.deleteTrace(target.id);
                  remove(target);
                } catch (e) {
                  if (errorCodeOf(e) === "NOT_FOUND") onGone(target);
                  else setError(errorMessage(e));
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
  onGone,
  onVisibility,
  onEdit,
  onShare,
  onDelete,
}: {
  trace: TraceItem;
  canExtend: boolean;
  onUpdated(t: TraceItem): void;
  onGone(): void;
  onVisibility(v: TraceItem["visibility"]): void;
  onEdit(): void;
  onShare(): void;
  onDelete(): void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [extended, setExtended] = useState(false);
  async function extend() {
    setError(null);
    setExtended(false);
    try {
      onUpdated((await api.patchTrace(trace.id, { extendExpiry: true })).trace);
      setExtended(true);
    } catch (e) {
      if (errorCodeOf(e) === "NOT_FOUND") onGone();
      else setError(errorMessage(e));
    }
  }
  return (
    <tr className="block space-y-1 border-t border-slate-100 px-3 py-3 first:border-t-0 sm:table-row sm:space-y-0 sm:px-0 sm:py-0">
      <td className="block w-full min-w-0 sm:table-cell sm:px-3 sm:py-2">
        <div className="[overflow-wrap:anywhere]">
          <Link to={`/t/${trace.id}`} title={trace.title} className={`line-clamp-2 font-medium ${textLink}`}>
            {trace.title}
          </Link>
          {trace.description && (
            <p className="mt-1 line-clamp-2 max-w-md text-xs text-slate-600" title={trace.description}>
              {trace.description}
            </p>
          )}
          <div className="mt-1 flex flex-wrap gap-1">
            {trace.hasSourceCode && <Badge tone="warn">source</Badge>}
            {trace.isScrubbed && <Badge tone="ok">scrubbed</Badge>}
            {trace.tags.map((tag) => (
              <Badge key={tag} tone="neutral">
                {tag}
              </Badge>
            ))}
          </div>
          <div className="mt-0.5 text-xs text-slate-500">{formatDate(trace.createdAt)}</div>
        </div>
        {error && <div className="mt-1 break-words text-xs text-red-700">{error}</div>}
      </td>
      <td className="mr-3 inline-block whitespace-nowrap text-slate-600 sm:table-cell sm:px-3 sm:py-2 sm:text-inherit">
        {formatBytes(trace.compressedBytes)}
      </td>
      <td className="mr-3 inline-block sm:table-cell sm:px-3 sm:py-2">
        <select
          value={trace.visibility}
          onChange={(e) => onVisibility(e.currentTarget.value as TraceItem["visibility"])}
          className={FIELD_SM}
          aria-label="Visibility"
        >
          <option value="private">Private</option>
          <option value="unlisted_link">Link-shared</option>
        </select>
      </td>
      <td className="inline-flex items-center gap-1 whitespace-nowrap text-slate-600 sm:table-cell sm:px-3 sm:py-2 sm:text-inherit">
        {trace.expiresAt === null ? "Never" : formatCountdown(trace.expiresAt)}
        {canExtend && (
          <Button variant="ghost" size="sm" className="ml-1" onClick={() => void extend()}>
            Extend
          </Button>
        )}
        <span role="status" className="text-xs text-emerald-700">
          {extended && "Extended"}
        </span>
      </td>
      <td className="block pt-1 sm:table-cell sm:px-3 sm:py-2 sm:pt-2">
        <div className="flex gap-2 sm:flex-nowrap">
          <ActionButton
            label="Edit"
            icon={<PencilIcon className="h-4 w-4" />}
            collapse="mid"
            onClick={onEdit}
          />
          <ActionButton
            label="Share"
            icon={<LinkIcon className="h-4 w-4" />}
            collapse="mid"
            onClick={onShare}
          />
          <ActionButton
            label="Delete"
            variant="danger-outline"
            icon={<TrashIcon className="h-4 w-4" />}
            collapse="mid"
            onClick={onDelete}
          />
        </div>
      </td>
    </tr>
  );
}

function EditTraceModal({
  trace,
  onUpdated,
  onClose,
}: {
  trace: TraceItem;
  onUpdated(trace: TraceItem): void;
  onClose(): void;
}) {
  const id = useId();
  const savedTags = trace.tags.join(", ");
  const [title, setTitle] = useState(trace.title);
  const [description, setDescription] = useState(trace.description);
  const [tags, setTags] = useState(savedTags);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="Edit trace" testId="edit-trace-modal" closeDisabled={saving} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (saving) return;
          // Only send what was edited: this copy may be older than what another tab saved.
          const body: PatchTraceRequest = {
            ...(title === trace.title ? {} : { title: title.trim() }),
            ...(description === trace.description ? {} : { description: description.trim() }),
            ...(tags === savedTags ? {} : { tags: parseTags(tags) }),
          };
          if (Object.keys(body).length === 0) return onClose();
          const invalid = body.tags && tagsError(body.tags);
          if (invalid) return setError(invalid);
          setSaving(true);
          setError(null);
          try {
            const result = await api.patchTrace(trace.id, body);
            onUpdated(result.trace);
            onClose();
          } catch (error) {
            setError(errorMessage(error));
            setSaving(false);
          }
        }}
      >
        <div className="space-y-1">
          <label htmlFor={`${id}-title`} className="text-sm font-medium">
            Title
          </label>
          <input
            id={`${id}-title`}
            value={title}
            onChange={(event) => setTitle(event.currentTarget.value)}
            maxLength={120}
            required
            className={`w-full ${FIELD}`}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${id}-description`} className="text-sm font-medium">
            Description
          </label>
          <textarea
            id={`${id}-description`}
            value={description}
            onChange={(event) => setDescription(event.currentTarget.value)}
            maxLength={500}
            rows={3}
            className={`w-full ${FIELD}`}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${id}-tags`} className="text-sm font-medium">
            Tags (comma-separated)
          </label>
          <input
            id={`${id}-tags`}
            value={tags}
            onChange={(event) => setTags(event.currentTarget.value)}
            className={`w-full ${FIELD}`}
          />
        </div>
        <ErrorText>{error}</ErrorText>
        <div className="flex justify-end gap-3">
          <Button variant="secondary" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={saving || !title.trim()}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** A Free account holding more than Free allows: what is left after a Pro sponsorship ends (PLAN §14.7). */
function overFreeLimits(me: MeResponse): boolean {
  if (me.user?.tier !== "free") return false;
  const { maxStoredTraces, maxTotalBytes } = me.limits;
  return (
    (maxStoredTraces !== null && me.usage.traceCount > maxStoredTraces) ||
    (maxTotalBytes !== null && me.usage.usedBytes > maxTotalBytes)
  );
}

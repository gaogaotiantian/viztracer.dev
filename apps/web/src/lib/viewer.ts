// Viewer iframe helpers (PLAN §4 Flow 2, §7.3, §14.4). The parent (this app) never reads Perfetto state; it only
// (a) points hosted iframes at ticket URLs and (b) hands local files to the cookie-less /embed bridge.

export const VIEWER_SANDBOX = "allow-scripts allow-same-origin allow-downloads";

/** Numeric Perfetto deep-link params we forward from the page URL into the viewer hash route. */
export const FORWARDED_PARAMS = ["visStart", "visEnd", "ts", "dur"] as const;
const NUMERIC = /^\d{1,20}(\.\d{1,9})?$/;

export function forwardedParams(search: string): Array<[string, string]> {
  const params = new URLSearchParams(search);
  const out: Array<[string, string]> = [];
  for (const name of FORWARDED_PARAMS) {
    const v = params.get(name);
    if (v !== null && NUMERIC.test(v)) out.push([name, v]);
  }
  return out;
}

/**
 * `viewUrl` is `${VIEWER_ORIGIN}/perfetto/#!/?url=/t/<ticket>/trace.json.gz`; allowlisted params are appended to the hash query
 * (Perfetto parses route args from the fragment). Anything that isn't the expected viewer URL is rejected.
 */
export function hostedViewerSrc(viewUrl: string, viewerOrigin: string, search: string): string {
  const url = new URL(viewUrl);
  if (url.origin !== viewerOrigin || !url.hash.startsWith("#!/?url=")) {
    throw new Error("Unexpected viewer URL");
  }
  const extra = forwardedParams(search)
    .map(([k, v]) => `&${k}=${v}`)
    .join("");
  return `${viewUrl}${extra}`;
}

export const EMBED_READY = "vt:viewer-ready";
export const EMBED_OPEN = "vt:open-buffer";

export interface EmbedOpenMessage {
  type: typeof EMBED_OPEN;
  buffer: ArrayBuffer;
  title: string;
}

export interface EmbedTarget {
  postMessage(message: EmbedOpenMessage, targetOrigin: string, transfer: Transferable[]): void;
}

export interface EmbedBridgeOptions {
  viewerOrigin: string;
  /** The iframe's current contentWindow (checked against `event.source`). */
  getTarget(): (EmbedTarget & object) | null;
  /** Reads a FRESH ArrayBuffer from the File for every open (it is transferred away). */
  loadBuffer(): Promise<ArrayBuffer>;
  title: string;
  onOpened?(): void;
  onError?(err: unknown): void;
}

/**
 * Parent side of the /embed protocol: wait for `{type:"vt:viewer-ready"}` from exactly VIEWER_ORIGIN and exactly our
 * iframe, then transfer `{type:"vt:open-buffer", buffer, title}` to VIEWER_ORIGIN. Returns the message handler.
 */
export function createEmbedMessageHandler(opts: EmbedBridgeOptions): (ev: MessageEvent) => Promise<void> {
  return async (ev) => {
    if (ev.origin !== opts.viewerOrigin) return;
    const target = opts.getTarget();
    if (!target || ev.source !== target) return;
    const data: unknown = ev.data;
    if (typeof data !== "object" || data === null || !("type" in data) || data.type !== EMBED_READY) return;
    try {
      const buffer = await opts.loadBuffer();
      target.postMessage({ type: EMBED_OPEN, buffer, title: opts.title }, opts.viewerOrigin, [buffer]);
      opts.onOpened?.();
    } catch (err) {
      opts.onError?.(err);
    }
  };
}

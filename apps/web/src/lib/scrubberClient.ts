import type {
  ErrorCode,
  InspectResult,
  PrepareOptions,
  PrepareResult,
  ScrubberRequest,
  ScrubberResponse,
} from "@vt/contracts";

export type ScrubPhase = Extract<ScrubberResponse, { type: "PROGRESS" }>["phase"];
export type ProgressFn = (phase: ScrubPhase, percent: number) => void;

export class ScrubberClientError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "ScrubberClientError";
    this.code = code;
  }
  get cancelled(): boolean {
    return this.code === "INTERNAL_ERROR" && this.message === "CANCELLED";
  }
}

/** The worker script could not load (e.g. a tab left open across a deploy) or crashed. */
export class ScrubberWorkerError extends Error {
  constructor() {
    super("The trace could not be processed. This page may be out of date. Please reload it and try again.");
    this.name = "ScrubberWorkerError";
  }
}

export interface ScrubberTask<T> {
  promise: Promise<T>;
  cancel(): void;
}

export interface ScrubberClient {
  inspect(file: File, onProgress?: ProgressFn, limit?: number): ScrubberTask<InspectResult>;
  prepare(
    file: File,
    options: PrepareOptions,
    onProgress?: ProgressFn,
    limit?: number,
  ): ScrubberTask<PrepareResult>;
}

/** Minimal surface of a Worker so tests can inject a fake. */
export interface WorkerLike {
  postMessage(message: ScrubberRequest): void;
  addEventListener(type: "message", listener: (ev: MessageEvent<ScrubberResponse>) => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

let counter = 0;
const nextId = () => `req_${Date.now().toString(36)}_${(counter++).toString(36)}`;

export function createScrubberClient(worker: WorkerLike, onFailed?: () => void): ScrubberClient {
  let failed = false;
  const pending = new Map<
    string,
    { resolve(v: unknown): void; reject(e: unknown): void; onProgress: ProgressFn | undefined }
  >();
  worker.addEventListener("message", (ev) => {
    const msg = ev.data;
    const p = pending.get(msg.id);
    if (!p) return;
    if (msg.type === "PROGRESS") {
      p.onProgress?.(msg.phase, msg.percent);
      return;
    }
    pending.delete(msg.id);
    if (msg.type === "ERROR") p.reject(new ScrubberClientError(msg.code, msg.message));
    else p.resolve(msg.result);
  });

  worker.addEventListener("error", () => {
    failed = true;
    for (const p of pending.values()) p.reject(new ScrubberWorkerError());
    pending.clear();
    onFailed?.();
  });

  function start<T>(build: (id: string) => ScrubberRequest, onProgress?: ProgressFn): ScrubberTask<T> {
    if (failed) return { promise: Promise.reject(new ScrubberWorkerError()), cancel() {} };
    const id = nextId();
    const promise = new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: (v) => resolve(v as T), reject, onProgress });
    });
    worker.postMessage(build(id));
    return { promise, cancel: () => worker.postMessage({ id: nextId(), type: "CANCEL", idToCancel: id }) };
  }

  return {
    inspect: (file, onProgress, limit) =>
      start<InspectResult>(
        (id) => ({ id, type: "INSPECT", file, ...(limit === undefined ? {} : { limit }) }),
        onProgress,
      ),
    prepare: (file, options, onProgress, limit) =>
      start<PrepareResult>(
        (id) => ({ id, type: "PREPARE_UPLOAD", file, options, ...(limit === undefined ? {} : { limit }) }),
        onProgress,
      ),
  };
}

let shared: ScrubberClient | null = null;

/** Lazily spawns the single shared scrubber worker (same-origin module worker; CSP worker-src 'self'). */
export function getScrubberClient(): ScrubberClient {
  if (!shared) {
    const worker = new Worker(new URL("../workers/scrubber.worker.ts", import.meta.url), { type: "module" });
    // Drop a failed worker so the next attempt starts a new one.
    shared = createScrubberClient(worker, () => {
      worker.terminate();
      shared = null;
    });
  }
  return shared;
}

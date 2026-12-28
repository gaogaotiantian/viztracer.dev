import type { ErrorCode, ScrubberRequest, ScrubberResponse } from "@vt/contracts";
import { isAbortError, ScrubberError } from "./errors";
import { inspectTrace } from "./inspect";
import { prepareUpload } from "./prepare";

export type PostFn = (res: ScrubberResponse) => void;
export type ScrubberMessageHandler = (req: ScrubberRequest, post: PostFn) => Promise<void>;

function toError(e: unknown): { code: ErrorCode; message: string } {
  if (e instanceof ScrubberError) return { code: e.code, message: e.message };
  if (isAbortError(e)) return { code: "INTERNAL_ERROR", message: "CANCELLED" };
  return { code: "INTERNAL_ERROR", message: e instanceof Error ? e.message : String(e) };
}

/**
 * RPC dispatcher for the scrubber Web Worker (PLAN §15.1). The worker entrypoint does
 * `self.onmessage = (e) => handle(e.data, (r) => self.postMessage(r))`.
 * A cancelled request answers with `{type:"ERROR", code:"INTERNAL_ERROR", message:"CANCELLED"}`.
 */
export function createScrubberWorkerHandler(): ScrubberMessageHandler {
  const controllers = new Map<string, AbortController>();
  return async (req, post) => {
    if (req.type === "CANCEL") {
      controllers.get(req.idToCancel)?.abort();
      return;
    }
    const id = req.id;
    const ctl = new AbortController();
    controllers.set(id, ctl);
    const onProgress = (
      phase: "decompressing" | "scanning" | "rewriting" | "compressing" | "hashing",
      percent: number,
    ) => post({ id, type: "PROGRESS", phase, percent });
    try {
      if (req.type === "INSPECT") {
        const result = await inspectTrace(req.file, { onProgress, signal: ctl.signal, limit: req.limit });
        post({ id, type: "INSPECT_OK", result });
      } else {
        const result = await prepareUpload(req.file, req.options, {
          onProgress,
          signal: ctl.signal,
          limit: req.limit,
        });
        post({ id, type: "PREPARE_OK", result });
      }
    } catch (e) {
      const { code, message } = toError(e);
      post({ id, type: "ERROR", code, message });
    } finally {
      controllers.delete(id);
    }
  };
}

/** Shared default dispatcher (one per worker global). */
const defaultHandler = createScrubberWorkerHandler();
export const handleScrubberMessage: ScrubberMessageHandler = (req, post) => defaultHandler(req, post);

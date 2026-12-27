import { MAX_DECOMPRESSED_BYTES_V1 } from "@vt/contracts";
import { isAbortError, ScrubberError } from "./errors";
import { ByteLimitTransformStream } from "./limit";

type ByteTransform = TransformStream<Uint8Array, Uint8Array>;

export type ProgressPhase = "decompressing" | "scanning" | "rewriting" | "compressing" | "hashing";
export type ProgressFn = (phase: ProgressPhase, percent: number) => void;

export interface OpenOptions {
  signal?: AbortSignal | undefined;
  limit?: number | undefined;
}

/** Decompressed (or raw) trace bytes, capped at the requested limit or absolute v1.0 safety ceiling. */
export interface TraceSource {
  readonly isGzipped: boolean;
  readonly size: number;
  /** Bytes of the *input file* consumed so far (basis for progress percentages). */
  bytesRead(): number;
  read(): Promise<Uint8Array | null>;
  close(): Promise<void>;
}

export async function isGzipFile(file: Blob): Promise<boolean> {
  if (file.size < 2) return false;
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  return head[0] === 0x1f && head[1] === 0x8b;
}

export async function openTraceSource(file: Blob, opts: OpenOptions = {}): Promise<TraceSource> {
  const isGzipped = await isGzipFile(file);
  let consumed = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      consumed += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  let stream: ReadableStream<Uint8Array> = file.stream().pipeThrough(counter);
  if (isGzipped) stream = stream.pipeThrough(new DecompressionStream("gzip") as unknown as ByteTransform);
  stream = stream.pipeThrough(
    new ByteLimitTransformStream(
      Math.min(opts.limit ?? MAX_DECOMPRESSED_BYTES_V1, MAX_DECOMPRESSED_BYTES_V1),
    ),
  );
  const reader = stream.getReader();
  const signal = opts.signal;
  return {
    isGzipped,
    size: file.size,
    bytesRead: () => consumed,
    async read() {
      if (signal?.aborted) throw abortError();
      try {
        const r = await reader.read();
        return r.done ? null : r.value;
      } catch (e) {
        throw mapStreamError(e, isGzipped);
      }
    },
    async close() {
      await reader.cancel().catch(() => undefined);
    },
  };
}

export function abortError(): Error {
  return new DOMException("The operation was aborted.", "AbortError");
}

function mapStreamError(e: unknown, isGzipped: boolean): Error {
  if (e instanceof ScrubberError || isAbortError(e)) return e as Error;
  if (isGzipped) {
    return new ScrubberError(
      "INVALID_GZIP",
      `Corrupt gzip data: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return new ScrubberError(
    "INTERNAL_ERROR",
    `Failed to read the file: ${e instanceof Error ? e.message : String(e)}`,
  );
}

export function makeProgress(fn: ProgressFn | undefined, phase: ProgressPhase, src: TraceSource): () => void {
  if (fn === undefined) return () => undefined;
  let last = -1;
  return () => {
    const pct = src.size === 0 ? 100 : Math.min(100, Math.floor((src.bytesRead() / src.size) * 100));
    if (pct !== last) {
      last = pct;
      fn(phase, pct);
    }
  };
}

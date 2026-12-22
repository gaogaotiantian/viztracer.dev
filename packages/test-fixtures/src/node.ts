// Node-only helpers (separate entry: "@vt/test-fixtures/node"). Cache large generated fixtures on disk under
// packages/test-fixtures/generated/ (git-ignored) so repeated test runs don't regenerate them.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import {
  gzipBombStream,
  LARGE_TRACE_RAW_BYTES,
  largeTraceGzipStream,
  largeTraceStream,
  oversizeRawTraceStream,
} from "./large";

export const GENERATED_DIR = path.resolve(import.meta.dirname, "..", "generated");

export function generatedPath(name: string): string {
  return path.join(GENERATED_DIR, name);
}

/** Write `make()` to `generated/<name>` unless it already exists (delete the folder to regenerate). Returns the path. */
export async function ensureGeneratedFile(
  name: string,
  make: () => ReadableStream<Uint8Array>,
): Promise<string> {
  const file = generatedPath(name);
  try {
    if ((await stat(file)).size > 0) return file;
  } catch {
    // not generated yet
  }
  await mkdir(GENERATED_DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await pipeline(Readable.fromWeb(make() as NodeWebReadableStream<Uint8Array>), createWriteStream(tmp));
  await rename(tmp, file);
  return file;
}

/** 250 MiB raw trace, gzip-compressed (≈ 25 MiB). */
export const ensureLargeTraceGz = () =>
  ensureGeneratedFile("large-250MiB.json.gz", () =>
    largeTraceGzipStream({ targetBytes: LARGE_TRACE_RAW_BYTES }),
  );
/** 250 MiB raw trace, uncompressed. */
export const ensureLargeTraceRaw = () =>
  ensureGeneratedFile("large-250MiB.json", () => largeTraceStream({ targetBytes: LARGE_TRACE_RAW_BYTES }));
/** 600 MiB raw (> 512 MiB cap) trace. */
export const ensureOversizeRaw = () => ensureGeneratedFile("oversize-600MiB.json", oversizeRawTraceStream);
/** ~0.7 MiB gzip bomb expanding to 700 MiB. */
export const ensureGzipBomb = () => ensureGeneratedFile("bomb.json.gz", gzipBombStream);

/** Stream a file from disk as a web ReadableStream (e.g. to wrap in `new File([...])` or feed a scanner). */
export function streamFromFile(file: string): ReadableStream<Uint8Array> {
  return Readable.toWeb(createReadStream(file)) as unknown as ReadableStream<Uint8Array>;
}

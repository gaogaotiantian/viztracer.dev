import type { ApiClient, PrepareResult, UploadHeaderMetaInput, UploadResponse } from "@vt/contracts";

export interface UploadPreparedInput {
  prepared: PrepareResult;
  title: string;
  description: string;
  tags: string[];
  turnstileToken: string | null;
  signal?: AbortSignal;
}

/** Single-PUT upload (PLAN §4 Flow 1) of a scrubber-prepared gzip blob. */
export function uploadPrepared(client: ApiClient, input: UploadPreparedInput): Promise<UploadResponse> {
  const meta: UploadHeaderMetaInput = {
    title: input.title,
    description: input.description,
    tags: input.tags,
    hasSourceCode: input.prepared.hasSourceCode,
    isScrubbed: input.prepared.isScrubbed,
    summary: input.prepared.summary,
  };
  return client.upload({
    blob: input.prepared.gzippedBlob,
    meta,
    sha256: input.prepared.sha256Hex,
    ...(input.turnstileToken ? { turnstileToken: input.turnstileToken } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export function parseTags(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
        .map((t) => t.slice(0, 24)),
    ),
  ].slice(0, 10);
}

export function defaultTitle(fileName: string): string {
  const base = fileName.replace(/\.json(\.gz)?$/i, "").trim();
  return (base || "trace").slice(0, 120);
}

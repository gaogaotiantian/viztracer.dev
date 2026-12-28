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
        .filter((t) => t.length > 0),
    ),
  ];
}

/** Why the API would reject these tags, or null when they are fine. */
export function tagsError(tags: string[]): string | null {
  const long = tags.find((t) => t.length > 24);
  if (long) return `Tags can have at most 24 characters. Please shorten “${long}”.`;
  if (tags.length > 10) return `A trace can have at most 10 tags. You entered ${tags.length}.`;
  return null;
}

export function defaultTitle(fileName: string): string {
  const base = fileName.replace(/\.json(\.gz)?$/i, "").trim();
  return (base || "trace").slice(0, 120);
}

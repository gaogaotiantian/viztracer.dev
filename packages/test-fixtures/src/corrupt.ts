import { gzip, utf8 } from "./bytes";
import { NON_TRACE_JSON, NON_TRACE_TEXT, smallTraceV2 } from "./traces";

/** Valid gzip whose content is plain text (not JSON). */
export function nonTraceGzip(): Promise<Uint8Array<ArrayBuffer>> {
  return gzip(NON_TRACE_TEXT);
}

/** Valid gzip of valid JSON that lacks `traceEvents`. */
export function nonTraceJsonGzip(): Promise<Uint8Array<ArrayBuffer>> {
  return gzip(NON_TRACE_JSON);
}

/** Starts with a correct gzip header, but the deflate body is damaged (decompression errors mid-stream). */
export async function corruptGzip(): Promise<Uint8Array<ArrayBuffer>> {
  const good = await gzip(smallTraceV2().repeat(40));
  const bad = good.slice();
  for (let i = 20; i < Math.min(bad.length - 8, 80); i++) bad[i] = (bad[i] ?? 0) ^ 0xa5;
  return bad.slice(0, Math.max(40, bad.length - 12)); // also truncate the trailer
}

/** Bytes that do not start with 0x1f 0x8b. */
export function notGzipBytes(): Uint8Array<ArrayBuffer> {
  return utf8("PK\u0003\u0004 this is not gzip at all");
}

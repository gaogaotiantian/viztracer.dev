// Small R2 helpers shared by the API (uploads, cron, moderation).

/** R2 `delete` accepts at most 1000 keys per call. */
export const R2_DELETE_CHUNK = 1000;

/** Delete keys in chunks of ≤ 1000. Returns true iff every chunk succeeded (missing keys are not errors). */
export async function deleteKeys(bucket: R2Bucket, keys: readonly string[]): Promise<boolean> {
  let ok = true;
  for (let i = 0; i < keys.length; i += R2_DELETE_CHUNK) {
    try {
      await bucket.delete(keys.slice(i, i + R2_DELETE_CHUNK));
    } catch {
      ok = false;
    }
  }
  return ok;
}

/**
 * Copy `fromKey` → `toKey` by streaming (never buffers the object), preserving http/custom metadata.
 * Returns false when the source does not exist; rejects on R2 errors. Does NOT delete the source.
 */
export async function copyObject(bucket: R2Bucket, fromKey: string, toKey: string): Promise<boolean> {
  const src = await bucket.get(fromKey);
  if (!src) return false;
  await bucket.put(toKey, src.body, {
    httpMetadata: src.httpMetadata ?? {},
    customMetadata: src.customMetadata ?? {},
  });
  return true;
}

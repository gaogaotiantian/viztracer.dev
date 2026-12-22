// Web-stream/Uint8Array helpers shared by every fixture. Works in Node 22 and workerd (no node:* imports).

export const KiB = 1024;
export const MiB = 1024 * 1024;

const encoder = new TextEncoder();

export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(text);
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Wrap bytes in a single-chunk (or `chunkSize`-chunked) ReadableStream. */
export function bytesToStream(bytes: Uint8Array, chunkSize = 64 * KiB): ReadableStream<Uint8Array> {
  let off = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (off >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.subarray(off, off + chunkSize));
      off += chunkSize;
    },
  });
}

/** Counts bytes passing through; resolves via `total()` once the stream has been fully consumed. */
export function countingStream(): { stream: TransformStream<Uint8Array, Uint8Array>; total: () => number } {
  let n = 0;
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      n += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  return { stream, total: () => n };
}

/** Drain a stream, returning how many bytes it produced (never holds the data). */
export async function countBytes(stream: ReadableStream<Uint8Array>): Promise<number> {
  let n = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return n;
    n += value.byteLength;
  }
}

/** Pull-based generator → ReadableStream with back-pressure (only generates when the consumer reads). */
export function generatorToStream(gen: Iterator<string | Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const r = gen.next();
      if (r.done) {
        controller.close();
        return;
      }
      controller.enqueue(typeof r.value === "string" ? encoder.encode(r.value) : r.value);
    },
  });
}

export function gzipStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return stream.pipeThrough(new CompressionStream("gzip"));
}

export async function gzip(data: Uint8Array | string): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  return readAll(gzipStream(bytesToStream(bytes)));
}

export async function gunzip(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return readAll(bytesToStream(data).pipeThrough(new DecompressionStream("gzip")));
}

export async function gunzipText(data: Uint8Array): Promise<string> {
  return new TextDecoder().decode(await gunzip(data));
}

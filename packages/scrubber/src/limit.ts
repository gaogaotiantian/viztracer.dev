import { MAX_DECOMPRESSED_BYTES_V1 } from "@vt/contracts";
import { ScrubberError } from "./errors";

/**
 * Pass-through transform that errors with DECOMPRESSION_LIMIT_EXCEEDED once more than `limit` bytes went through.
 * Erroring the writable side cancels the upstream (e.g. a `DecompressionStream`), so a gzip bomb stops early.
 */
export class ByteLimitTransformStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(limit: number = MAX_DECOMPRESSED_BYTES_V1) {
    let total = 0;
    super({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > limit) {
          throw new ScrubberError(
            "DECOMPRESSION_LIMIT_EXCEEDED",
            `This trace is larger than the ${limit / (1024 * 1024)} MB limit for uncompressed traces.`,
          );
        }
        controller.enqueue(chunk);
      },
    });
  }
}

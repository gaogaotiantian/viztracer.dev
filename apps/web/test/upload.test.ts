import { createApiClient, decodeUploadMeta, type PrepareResult, TIER_LIMITS } from "@vt/contracts";
import { describe, expect, it, vi } from "vitest";
import { uploadPrepared } from "../src/lib/upload";
import { traceItem } from "./fixtures";

describe("single-PUT uploader", () => {
  it("sends gzip body with meta, checksum and Turnstile headers", async () => {
    const trace = traceItem({ visibility: "unlisted_link", shareUrl: "https://app.example/s/tok" });
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json(
        { trace, viewUrl: "https://app.example/s/tok", shareUrl: trace.shareUrl, anonDeleteToken: "del" },
        { status: 201 },
      ),
    );
    const client = createApiClient({ baseUrl: "", fetch: fetchMock });
    const prepared: PrepareResult = {
      gzippedBlob: new Blob([new Uint8Array([0x1f, 0x8b, 8])]),
      compressedBytes: 3,
      sha256Hex: "a".repeat(64),
      hasSourceCode: false,
      isScrubbed: true,
      summary: { eventCount: 10 },
    };
    const res = await uploadPrepared(client, {
      prepared,
      title: "My trace",
      description: "",
      tags: ["perf"],
      turnstileToken: "ts-token",
    });
    expect(res.anonDeleteToken).toBe("del");
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("/api/v1/uploads");
    expect(init?.method).toBe("PUT");
    const headers = new Headers(init?.headers);
    expect(headers.get("Content-Type")).toBe("application/gzip");
    expect(headers.get("X-Trace-Sha256")).toBe("a".repeat(64));
    expect(headers.get("X-Turnstile-Token")).toBe("ts-token");
    const meta = decodeUploadMeta(headers.get("X-Trace-Meta") ?? "");
    expect(meta).toMatchObject({ title: "My trace", tags: ["perf"], hasSourceCode: false, isScrubbed: true });
    expect(TIER_LIMITS.anonymous.maxCompressedBytes).toBeGreaterThan(prepared.compressedBytes);
  });
});

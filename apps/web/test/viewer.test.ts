import { describe, expect, it, vi } from "vitest";
import {
  createEmbedMessageHandler,
  type EmbedTarget,
  forwardedParams,
  hostedViewerSrc,
} from "../src/lib/viewer";

const VIEWER = "https://viewer.example.com";

describe("hosted viewer src", () => {
  it("forwards only allowlisted numeric params", () => {
    expect(forwardedParams("?visStart=10&visEnd=20.5&ts=x&dur=3&url=https://evil&query=drop")).toEqual([
      ["visStart", "10"],
      ["visEnd", "20.5"],
      ["dur", "3"],
    ]);
    const viewUrl = `${VIEWER}/perfetto/#!/?url=/t/v1.k1.abc.def/trace.json.gz`;
    expect(hostedViewerSrc(viewUrl, VIEWER, "?visStart=1&ts=2")).toBe(`${viewUrl}&visStart=1&ts=2`);
    expect(() => hostedViewerSrc("https://evil.example/perfetto/#!/?url=/t/x", VIEWER, "")).toThrow();
  });
});

describe("embed bridge (parent side)", () => {
  function setup() {
    const postMessage = vi.fn<EmbedTarget["postMessage"]>();
    const target: EmbedTarget = { postMessage };
    const buffer = new ArrayBuffer(8);
    const handler = createEmbedMessageHandler({
      viewerOrigin: VIEWER,
      getTarget: () => target,
      loadBuffer: async () => buffer,
      title: "trace.json",
    });
    return { postMessage, target, buffer, handler };
  }
  const ev = (init: { origin: string; source: unknown; data: unknown }) => init as unknown as MessageEvent;

  it("ignores foreign origins, foreign sources and unrelated messages", async () => {
    const { postMessage, target, handler } = setup();
    await handler(ev({ origin: "https://evil.example", source: target, data: { type: "vt:viewer-ready" } }));
    await handler(ev({ origin: VIEWER, source: {}, data: { type: "vt:viewer-ready" } }));
    await handler(ev({ origin: VIEWER, source: target, data: { type: "something-else" } }));
    await handler(ev({ origin: VIEWER, source: target, data: "vt:viewer-ready" }));
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("transfers the buffer to exactly the viewer origin once ready", async () => {
    const { postMessage, target, buffer, handler } = setup();
    await handler(ev({ origin: VIEWER, source: target, data: { type: "vt:viewer-ready" } }));
    expect(postMessage).toHaveBeenCalledWith(
      { type: "vt:open-buffer", buffer, title: "trace.json" },
      VIEWER,
      [buffer],
    );
  });
});

import { type ApiClient, createApiClient, type PatchTraceRequest, type TraceItem } from "@vt/contracts";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShareModal } from "../src/components/ShareModal";
import { traceItem } from "./fixtures";
import { click, flush, type Rendered, render } from "./render";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
});

function fakeApi(patches: PatchTraceRequest[]): ApiClient {
  const client = createApiClient({ baseUrl: "", fetch: async () => new Response(null, { status: 500 }) });
  client.patchTrace = async (_id, body) => {
    patches.push(body);
    return { trace: traceItem({ visibility: "unlisted_link", shareUrl: "https://app.example/s/tok" }) };
  };
  return client;
}

describe("ShareModal", () => {
  it("warns before link-sharing a trace that contains source code", async () => {
    const patches: PatchTraceRequest[] = [];
    let updated: TraceItem | null = null;
    view = await render(
      <ShareModal
        trace={traceItem({ hasSourceCode: true })}
        onClose={() => {}}
        onUpdated={(t) => {
          updated = t;
        }}
        client={fakeApi(patches)}
      />,
    );
    await click(view.byTestId("visibility-unlisted"));
    expect(view.byTestId("source-share-warning")).not.toBeNull();
    expect(patches).toHaveLength(0);
    await click(view.byTestId("confirm-share-source"));
    await flush();
    expect(patches).toEqual([{ visibility: "unlisted_link" }]);
    expect(updated).not.toBeNull();
  });

  it("shares a source-free trace without a warning", async () => {
    const patches: PatchTraceRequest[] = [];
    view = await render(
      <ShareModal
        trace={traceItem({ hasSourceCode: false })}
        onClose={() => {}}
        onUpdated={() => {}}
        client={fakeApi(patches)}
      />,
    );
    await click(view.byTestId("visibility-unlisted"));
    await flush();
    expect(view.byTestId("source-share-warning")).toBeNull();
    expect(patches).toEqual([{ visibility: "unlisted_link" }]);
  });

  it("Escape returns from the warning to the share dialog", async () => {
    const onClose = vi.fn();
    view = await render(
      <ShareModal
        trace={traceItem({ hasSourceCode: true })}
        onClose={onClose}
        onUpdated={() => {}}
        client={fakeApi([])}
      />,
    );
    await click(view.byTestId("visibility-unlisted"));
    await act(async () => {
      view?.byTestId("share-modal")?.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
    });
    expect(view.byTestId("source-share-warning")).toBeNull();
    expect(view.byTestId("share-modal")).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(view.byTestId("visibility-private"));
    await click(view.byTestId("visibility-unlisted"));
    const keepPrivate = Array.from(view.container.querySelectorAll("button")).find(
      (button) => button.textContent === "Keep private",
    );
    await click(keepPrivate ?? null);
    expect(document.activeElement).toBe(view.byTestId("visibility-private"));
  });
});

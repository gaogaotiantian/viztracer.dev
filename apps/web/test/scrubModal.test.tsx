import {
  type ApiClient,
  createApiClient,
  type PrepareOptions,
  type PrepareResult,
  type UploadResponse,
} from "@vt/contracts";
import { act, type ReactNode } from "react";
import { Link } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPrepareOptions, ScrubModal } from "../src/components/ScrubModal";
import type { ScrubberClient } from "../src/lib/scrubberClient";
import { anonMe, inspectResult, traceItem, userMe } from "./fixtures";
import { click, flush, type Rendered, renderDataRouter } from "./render";

function render(node: ReactNode) {
  return renderDataRouter([
    {
      path: "/",
      element: (
        <>
          <Link to="/other" data-testid="navigate-away">
            Other page
          </Link>
          {node}
        </>
      ),
    },
    { path: "/other", element: <p>Other page</p> },
  ]);
}

const file = new File(['{"traceEvents":[]}'], "trace.json");
const NoTurnstile = () => null;
const Turnstile = ({ onToken }: { onToken(token: string | null): void }) => (
  <button type="button" onClick={() => onToken("valid")}>
    Verify
  </button>
);
let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
});

function fakeScrubber(): ScrubberClient & { calls: PrepareOptions[] } {
  const calls: PrepareOptions[] = [];
  const result: PrepareResult = {
    gzippedBlob: new Blob([new Uint8Array([0x1f, 0x8b])]),
    compressedBytes: 2,
    sha256Hex: "b".repeat(64),
    hasSourceCode: true,
    isScrubbed: false,
    summary: {},
  };
  return {
    calls,
    inspect: () => ({ promise: Promise.resolve(inspectResult()), cancel() {} }),
    prepare: (_f, options) => {
      calls.push(options);
      return { promise: Promise.resolve(result), cancel() {} };
    },
  };
}

function fakeApi(): ApiClient & { uploads: number } {
  const trace = traceItem();
  const base = createApiClient({
    baseUrl: "",
    fetch: async () =>
      Response.json(
        { trace, viewUrl: "https://app.example/t/x", shareUrl: null, anonDeleteToken: null },
        { status: 201 },
      ),
  });
  const wrapped = Object.assign(base, { uploads: 0 });
  const upload = base.upload.bind(base);
  wrapped.upload = (input) => {
    wrapped.uploads++;
    return upload(input);
  };
  return wrapped;
}

describe("ScrubModal version gate", () => {
  it("blocks anonymous upload of a trace that cannot be scrubbed and prompts to upgrade", async () => {
    const scrubber = fakeScrubber();
    view = await render(
      <ScrubModal
        file={file}
        inspect={inspectResult({
          viztracerVersion: "1.1.1",
          scrubSupported: false,
          hasLegacyTopLevelKeys: true,
        })}
        me={anonMe}
        onClose={() => {}}
        deps={{ scrubber, api: fakeApi(), Turnstile: NoTurnstile }}
      />,
    );
    expect(view.byTestId("upgrade-prompt")?.textContent).toContain("VizTracer ≥ 2.0.0");
    expect(view.byTestId("scrub-confirm")).toBeNull();
    expect(scrubber.calls).toHaveLength(0);
  });

  it("lets a registered user upload an unsupported trace unmodified ({scrub:false})", async () => {
    const scrubber = fakeScrubber();
    const api = fakeApi();
    view = await render(
      <ScrubModal
        file={file}
        inspect={inspectResult({ viztracerVersion: "1.1.1", scrubSupported: false })}
        me={userMe}
        onClose={() => {}}
        deps={{ scrubber, api, Turnstile: NoTurnstile }}
      />,
    );
    expect((view.byTestId("mode-unmodified") as HTMLInputElement).checked).toBe(true);
    expect((view.byTestId("mode-scrub") as HTMLInputElement).disabled).toBe(true);
    await click(view.byTestId("scrub-confirm"));
    await flush();
    expect(scrubber.calls).toEqual([{ scrub: false }]);
    expect(api.uploads).toBe(1);
    expect(view.byTestId("upload-done")).not.toBeNull();
  });

  it("requires a Turnstile token before an anonymous scrubbed upload", async () => {
    view = await render(
      <ScrubModal
        file={file}
        inspect={inspectResult()}
        me={anonMe}
        onClose={() => {}}
        deps={{ scrubber: fakeScrubber(), api: fakeApi(), Turnstile: NoTurnstile }}
      />,
    );
    expect((view.byTestId("scrub-confirm") as HTMLButtonElement).disabled).toBe(true);
  });

  it("builds scrub options with strip + 4-target anonymization prefix", () => {
    expect(buildPrepareOptions("scrub", true, true, "/home/alice/proj/")).toEqual({
      scrub: true,
      stripSourceCode: true,
      anonymizePathPrefix: { from: "/home/alice/proj/", to: "<project>/" },
    });
    expect(buildPrepareOptions("scrub", false, true, null)).toEqual({ scrub: true, stripSourceCode: false });
  });
});

describe("ScrubModal upload lifecycle", () => {
  it("cancels preparation on dismissal and never starts a late upload", async () => {
    const api = fakeApi();
    const scrubber = fakeScrubber();
    let finish: (result: PrepareResult) => void = () => {};
    const cancel = vi.fn();
    const promise = new Promise<PrepareResult>((resolve) => {
      finish = resolve;
    });
    const prepared = await scrubber.prepare(file, { scrub: false }).promise;
    scrubber.prepare = () => ({ promise, cancel });
    const onClose = vi.fn();
    view = await render(
      <ScrubModal
        file={file}
        inspect={inspectResult()}
        me={userMe}
        onClose={onClose}
        deps={{ scrubber, api }}
      />,
    );
    await click(view.byTestId("scrub-confirm"));
    await click(view.container.querySelector('[aria-label="Close"]'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    await act(async () => {
      finish(prepared);
      await promise;
    });
    expect(api.uploads).toBe(0);
  });

  it("prevents all dismissal during PUT and displays the one-time token", async () => {
    const api = fakeApi();
    let finish: (result: UploadResponse) => void = () => {};
    const promise = new Promise<UploadResponse>((resolve) => {
      finish = resolve;
    });
    api.upload = () => promise;
    const onClose = vi.fn();
    view = await render(
      <ScrubModal
        file={file}
        inspect={inspectResult()}
        me={anonMe}
        onClose={onClose}
        deps={{ scrubber: fakeScrubber(), api, Turnstile }}
      />,
    );
    await click(view.container.querySelector("button:not([aria-label])"));
    await click(view.byTestId("scrub-confirm"));
    expect((view.container.querySelector('[aria-label="Close"]') as HTMLButtonElement).disabled).toBe(true);
    const closeButton = Array.from(view.container.querySelectorAll("button")).find(
      (button) => button.textContent === "Close",
    );
    expect(closeButton?.disabled).toBe(true);
    await click(closeButton ?? null);
    await click(view.container.querySelector('[aria-label="Close"]'));
    await act(async () => {
      view?.byTestId("scrub-modal")?.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      finish({
        trace: traceItem(),
        viewUrl: "https://app.example/t/x",
        shareUrl: "https://app.example/s/x",
        anonDeleteToken: "delete-once",
      });
      await promise;
    });
    expect((view.byTestId("delete-token") as HTMLInputElement).value).toBe("delete-once");
  });

  it("aborts the PUT on unmount", async () => {
    const api = fakeApi();
    let signal: AbortSignal | undefined;
    api.upload = (input) => {
      signal = input.signal;
      return new Promise<UploadResponse>(() => {});
    };
    view = await render(
      <ScrubModal
        file={file}
        inspect={inspectResult()}
        me={userMe}
        onClose={() => {}}
        deps={{ scrubber: fakeScrubber(), api }}
      />,
    );
    await click(view.byTestId("scrub-confirm"));
    expect(signal?.aborted).toBe(false);
    view.unmount();
    view = null;
    expect(signal?.aborted).toBe(true);
  });

  it("blocks route changes and warns before unloading until the upload result is shown", async () => {
    const api = fakeApi();
    let finish: (result: UploadResponse) => void = () => {};
    const promise = new Promise<UploadResponse>((resolve) => {
      finish = resolve;
    });
    api.upload = () => promise;
    const routed = await render(
      <ScrubModal
        file={file}
        inspect={inspectResult()}
        me={anonMe}
        onClose={() => {}}
        deps={{ scrubber: fakeScrubber(), api, Turnstile }}
      />,
    );
    view = routed;
    await click(view.container.querySelector("button:not([aria-label])"));
    await click(view.byTestId("scrub-confirm"));
    await click(view.byTestId("navigate-away"));
    expect(routed.router.state.location.pathname).toBe("/");
    const during = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(during);
    expect(during.defaultPrevented).toBe(true);
    await act(async () => {
      finish({
        trace: traceItem(),
        viewUrl: "https://app.example/t/x",
        shareUrl: "https://app.example/s/x",
        anonDeleteToken: "delete-once",
      });
      await promise;
    });
    expect((view.byTestId("delete-token") as HTMLInputElement).value).toBe("delete-once");
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
    await click(view.byTestId("navigate-away"));
    expect(routed.router.state.location.pathname).toBe("/other");
  });

  it("releases navigation and unload protection after an upload error", async () => {
    const api = fakeApi();
    let fail: (error: Error) => void = () => {};
    const promise = new Promise<UploadResponse>((_resolve, reject) => {
      fail = reject;
    });
    api.upload = () => promise;
    const routed = await render(
      <ScrubModal
        file={file}
        inspect={inspectResult()}
        me={userMe}
        onClose={() => {}}
        deps={{ scrubber: fakeScrubber(), api }}
      />,
    );
    view = routed;
    await click(view.byTestId("scrub-confirm"));
    await click(view.byTestId("navigate-away"));
    expect(routed.router.state.location.pathname).toBe("/");
    await act(async () => {
      fail(new Error("upload failed"));
      await promise.catch(() => {});
    });
    expect(view.container.textContent).toContain("upload failed");
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
    await click(view.byTestId("navigate-away"));
    expect(routed.router.state.location.pathname).toBe("/other");
  });
});

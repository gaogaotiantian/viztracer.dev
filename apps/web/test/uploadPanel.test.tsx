import {
  type ApiClient,
  ApiClientError,
  createApiClient,
  type MeResponse,
  type PrepareResult,
  type ScrubberRequest,
  type UploadResponse,
} from "@vt/contracts";
import { act, useEffect, useState } from "react";
import { Link } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { TurnstileWidgetProps } from "../src/components/TurnstileWidget";
import { UploadPanel, type UploadPanelDeps } from "../src/components/UploadPanel";
import { buildPrepareOptions, DEFAULT_PRIVACY_OPTIONS } from "../src/lib/prepare";
import { type ScrubberClient, ScrubberClientError, type WorkerLike } from "../src/lib/scrubberClient";
import { anonMe, inspectResult, traceItem, userMe } from "./fixtures";
import { click, flush, type Rendered, renderDataRouter } from "./render";

let view: Rendered | null = null;
let tokenSequence = 0;
let updateToken: (token: string | null) => void = () => {};
afterEach(() => {
  view?.unmount();
  view = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const file = new File(['{"traceEvents":[]}'], "example.json");
const prepared: PrepareResult = {
  gzippedBlob: new Blob([new Uint8Array([0x1f, 0x8b])]),
  compressedBytes: 2,
  sha256Hex: "b".repeat(64),
  hasSourceCode: false,
  isScrubbed: true,
  summary: {},
};
const result: UploadResponse = {
  trace: traceItem({ title: "example" }),
  viewUrl: "https://app.example/t/x",
  shareUrl: "https://app.example/s/shared",
  anonDeleteToken: "delete-once",
};
function Turnstile({ onToken }: TurnstileWidgetProps) {
  useEffect(() => {
    onToken(`test-token-${++tokenSequence}`);
  }, [onToken]);
  return null;
}
function ExpiringTurnstile({ onToken }: TurnstileWidgetProps) {
  useEffect(() => {
    updateToken = onToken;
    onToken("initial-token");
  }, [onToken]);
  return null;
}
let widgetMounts = 0;
function SilentTurnstile() {
  useEffect(() => {
    widgetMounts++;
  }, []);
  return <div data-testid="widget" />;
}
function fakes() {
  const api = createApiClient({ baseUrl: "", fetch: async () => new Response(null, { status: 500 }) });
  const upload = vi.fn<ApiClient["upload"]>().mockResolvedValue(result);
  api.upload = upload;
  const scrubber = {
    inspect: vi.fn<ScrubberClient["inspect"]>(() => ({
      promise: Promise.resolve(inspectResult()),
      cancel() {},
    })),
    prepare: vi.fn<ScrubberClient["prepare"]>(() => ({ promise: Promise.resolve(prepared), cancel() {} })),
  };
  return { api, upload, scrubber };
}
function Harness({
  me,
  deps,
  initialOptions,
}: {
  me: MeResponse;
  deps: UploadPanelDeps;
  initialOptions: typeof DEFAULT_PRIVACY_OPTIONS;
}) {
  const [selected, setSelected] = useState<File | null>(file);
  const [options, setOptions] = useState(initialOptions);
  return (
    <UploadPanel
      file={selected}
      me={me}
      options={options}
      onOptionsChange={setOptions}
      onFile={setSelected}
      onReset={() => setSelected(null)}
      onView={() => {}}
      onSignIn={() => {}}
      deps={deps}
    />
  );
}
function render(me: MeResponse, deps: UploadPanelDeps, initialOptions = DEFAULT_PRIVACY_OPTIONS) {
  return renderDataRouter([
    {
      path: "/",
      element: (
        <>
          <Link to="/other" data-testid="navigate-away">
            Other page
          </Link>
          <Harness me={me} initialOptions={initialOptions} deps={{ Turnstile, ...deps }} />
        </>
      ),
    },
    { path: "/other", element: <p>Other page</p> },
    { path: "/t/:id", element: <p>Private trace viewer</p> },
  ]);
}
function button(name: string) {
  return (
    Array.from(view?.container.querySelectorAll("button") ?? []).find(
      (element) => element.textContent === name,
    ) ?? null
  );
}

it("builds scrub options from privacy choices and the detected path prefix", () => {
  expect(buildPrepareOptions("scrub", true, true, "/home/alice/proj/")).toEqual({
    scrub: true,
    stripSourceCode: true,
    anonymizePathPrefix: { from: "/home/alice/proj/", to: "<project>/" },
  });
  expect(buildPrepareOptions("scrub", false, true, null)).toEqual({ scrub: true, stripSourceCode: false });
  expect(buildPrepareOptions("scrub", false, false, "/tmp/")).toEqual({
    scrub: true,
    stripSourceCode: false,
  });
  expect(buildPrepareOptions("unmodified", true, true, "/tmp/")).toEqual({ scrub: false });
});

it("blocks unsupported anonymous traces before preparation or upload", async () => {
  const { api, upload, scrubber } = fakes();
  scrubber.inspect.mockReturnValue({
    promise: Promise.resolve(inspectResult({ scrubSupported: false, viztracerVersion: "1.1.1" })),
    cancel() {},
  });
  view = await render(anonMe, { api, scrubber });
  expect(view.byTestId("upgrade-prompt")?.textContent).toContain(
    "Anonymous uploads require a trace recorded with VizTracer ≥ 2.0.0 for scrubbing.",
  );
  expect(view.byTestId("upgrade-prompt")?.textContent).toContain("pip install -U viztracer");
  expect(scrubber.prepare).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
  expect(button("Try again")).toBeNull();
});

it("does not offer retry when the compressed trace is too large", async () => {
  const { api, upload, scrubber } = fakes();
  scrubber.prepare.mockReturnValue({
    promise: Promise.resolve({ ...prepared, compressedBytes: anonMe.limits.maxCompressedBytes + 1 }),
    cancel() {},
  });
  view = await render(anonMe, { api, scrubber });
  expect(view.container.textContent).toContain(
    "This trace is 10 MB after compression, over the 10 MB compressed limit.",
  );
  expect(view.container.textContent).toContain("Sign in for free to upload traces up to 200 MB.");
  expect(button("Sign in for free")).not.toBeNull();
  expect(button("Try again")).toBeNull();
  expect(upload).not.toHaveBeenCalled();
});

it("explains the anonymous daily upload cap and offers sign-in", async () => {
  const { api, upload, scrubber } = fakes();
  upload.mockRejectedValue(
    new ApiClientError({ status: 429, code: "RATE_LIMITED", message: "Daily upload limit reached" }),
  );
  view = await render(anonMe, { api, scrubber });
  expect(view.container.textContent).toContain("Anonymous uploads are limited to 3 per day.");
  expect(view.container.textContent).toContain("Sign in for free to upload up to 15 traces a day.");
  expect(button("Sign in for free")).not.toBeNull();
  expect(button("Try again")).toBeNull();
});

it("explains the signed-in daily upload cap and UTC reset", async () => {
  const { api, upload, scrubber } = fakes();
  upload.mockRejectedValue(
    new ApiClientError({ status: 429, code: "RATE_LIMITED", message: "Daily upload limit reached" }),
  );
  view = await render(userMe, { api, scrubber });
  expect(view.container.textContent).toContain(
    "You've used your 15 uploads for today (resets at 00:00 UTC).",
  );
  expect(button("Try again")).toBeNull();
  expect(button("Sign in for free")).toBeNull();
});

it("distinguishes short-term rate limits from the daily cap", async () => {
  const { api, upload, scrubber } = fakes();
  upload.mockRejectedValue(
    new ApiClientError({
      status: 429,
      code: "RATE_LIMITED",
      message: "Rate limited",
      details: { scope: "upload" },
    }),
  );
  view = await render(anonMe, { api, scrubber });
  expect(view.container.textContent).toContain(
    "Too many uploads in a short time. Please wait a minute and try again.",
  );
  expect(button("Sign in for free")).toBeNull();
  expect(button("Try again")).toBeNull();
});

it("explains the stored trace count limit", async () => {
  const { api, upload, scrubber } = fakes();
  upload.mockRejectedValue(
    new ApiClientError({
      status: 403,
      code: "QUOTA_EXCEEDED",
      message: "Trace limit reached (25 / 25 traces)",
      details: { limit: "traces", used: 25, max: 25 },
    }),
  );
  view = await render(userMe, { api, scrubber });
  expect(view.container.textContent).toContain(
    "You can keep up to 25 traces on the free tier (25 / 25 used). Delete some traces to upload more.",
  );
  expect(button("Try again")).toBeNull();
});

it("explains the storage limit in MB", async () => {
  const { api, upload, scrubber } = fakes();
  upload.mockRejectedValue(
    new ApiClientError({
      status: 403,
      code: "QUOTA_EXCEEDED",
      message: "Storage quota reached",
      details: { limit: "storage", used: 480 * 1024 * 1024, max: 500 * 1024 * 1024 },
    }),
  );
  view = await render(userMe, { api, scrubber });
  expect(view.container.textContent).toContain(
    "Storage limit reached (480 MB of 500 MB used). Delete some traces to upload more.",
  );
});

it("overrides private settings for anonymous uploads and preserves the share link and delete token", async () => {
  const { api, upload, scrubber } = fakes();
  view = await render(
    anonMe,
    { api, scrubber },
    {
      mode: "unmodified",
      stripSourceCode: false,
      anonymize: false,
    },
  );
  expect(view.byTestId("upload-done")).not.toBeNull();
  expect((view.byTestId("share-url") as HTMLInputElement).value).toBe(result.shareUrl);
  expect((view.byTestId("delete-token") as HTMLInputElement).value).toBe("delete-once");
  expect(upload.mock.calls[0]?.[0].meta).toMatchObject({ title: "example", description: "", tags: [] });
  expect(scrubber.prepare.mock.calls[0]?.[1]).toEqual(
    buildPrepareOptions("scrub", true, true, "/home/alice/proj/"),
  );
  expect(view.container.textContent).toContain("were replaced with <project>/");
});

it("automatically sends a signed-in upload to its private viewer", async () => {
  const { api, upload, scrubber } = fakes();
  const routed = await render(userMe, { api, scrubber });
  view = routed;
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  expect(routed.router.state.location.pathname).toBe(`/t/${result.trace.id}`);
  expect(upload.mock.calls[0]?.[0].turnstileToken).toBeUndefined();
  expect(scrubber.inspect.mock.calls[0]?.[2]).toBe(userMe.limits.maxRawBytes);
});

it("lets a signed-in user recover from an old trace with a one-click unmodified upload", async () => {
  const { api, scrubber } = fakes();
  scrubber.inspect.mockReturnValue({
    promise: Promise.resolve(inspectResult({ scrubSupported: false })),
    cancel() {},
  });
  view = await render(userMe, { api, scrubber });
  expect(scrubber.prepare).not.toHaveBeenCalled();
  await click(button("Upload unmodified (private)"));
  expect(scrubber.prepare.mock.calls[0]?.[1]).toEqual({ scrub: false });
});

it("cancels preparation and ignores its late result", async () => {
  const { api, upload, scrubber } = fakes();
  let finish: (value: PrepareResult) => void = () => {};
  const pending = new Promise<PrepareResult>((resolve) => {
    finish = resolve;
  });
  const cancel = vi.fn();
  scrubber.prepare.mockReturnValue({ promise: pending, cancel });
  view = await render(userMe, { api, scrubber });
  await click(button("Cancel"));
  expect(cancel).toHaveBeenCalledOnce();
  await act(async () => {
    finish(prepared);
    await pending;
  });
  expect(upload).not.toHaveBeenCalled();
  expect(view.byTestId("dropzone-input")).not.toBeNull();
});

it("blocks navigation and unloading during upload, then protects the delete token until it is copied", async () => {
  const { api, upload, scrubber } = fakes();
  let finish: (value: UploadResponse) => void = () => {};
  const pending = new Promise<UploadResponse>((resolve) => {
    finish = resolve;
  });
  upload.mockReturnValue(pending);
  const routed = await render(anonMe, { api, scrubber });
  view = routed;
  expect(view.byTestId("upload-progress")?.textContent).toContain("Uploading");
  expect(button("Cancel")).toBeNull();
  await click(view.byTestId("navigate-away"));
  expect(routed.router.state.location.pathname).toBe("/");
  const during = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(during);
  expect(during.defaultPrevented).toBe(true);
  await act(async () => {
    finish(result);
    await pending;
  });
  expect(view.byTestId("delete-token")).not.toBeNull();
  const after = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(after);
  expect(after.defaultPrevented).toBe(true);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await click(view.byTestId("navigate-away"));
  await click(button("Upload another trace"));
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(routed.router.state.location.pathname).toBe("/");
  expect(view.byTestId("delete-token")).not.toBeNull();
  expect(view.byTestId("view-link")?.getAttribute("target")).toBe("_blank");

  const partial = view.byTestId("delete-token") as HTMLInputElement;
  partial.setSelectionRange(0, 3);
  await act(async () => {
    partial.dispatchEvent(new Event("copy", { bubbles: true }));
  });
  await click(view.byTestId("navigate-away"));
  expect(confirm).toHaveBeenCalledTimes(3);

  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  await click(view.byTestId("delete-token")?.parentElement?.querySelector("button") ?? null);
  const copied = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(copied);
  expect(copied.defaultPrevented).toBe(false);
  await click(view.byTestId("navigate-away"));
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(routed.router.state.location.pathname).toBe("/other");
});

it("uses a fresh verification token after an upload failure", async () => {
  const { api, upload, scrubber } = fakes();
  upload.mockRejectedValueOnce(new Error("Network unavailable"));
  view = await render(anonMe, { api, scrubber });
  expect(view.container.textContent).toContain("Check your connection and try again.");
  const afterError = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(afterError);
  expect(afterError.defaultPrevented).toBe(false);
  await click(button("Try again"));
  await flush();
  expect(view.byTestId("upload-done")).not.toBeNull();
  const first = upload.mock.calls[0]?.[0].turnstileToken;
  const second = upload.mock.calls[1]?.[0].turnstileToken;
  expect(first).toMatch(/^test-token-/);
  expect(second).toMatch(/^test-token-/);
  expect(second).not.toBe(first);
});

it("waits for a current token if verification expires during preparation", async () => {
  const { api, upload, scrubber } = fakes();
  let finish: (value: PrepareResult) => void = () => {};
  const pending = new Promise<PrepareResult>((resolve) => {
    finish = resolve;
  });
  scrubber.prepare.mockReturnValue({ promise: pending, cancel() {} });
  view = await render(anonMe, { api, scrubber, Turnstile: ExpiringTurnstile });
  await act(async () => {
    updateToken(null);
    finish(prepared);
    await pending;
  });
  expect(view.byTestId("upload-progress")?.textContent).toContain("Verifying…");
  expect(view.container.textContent).toContain("If a checkbox appears below, please tick it.");
  expect(upload).not.toHaveBeenCalled();
  await act(async () => {
    updateToken("current-token");
  });
  expect(view.byTestId("upload-done")).not.toBeNull();
  expect(upload.mock.calls[0]?.[0].turnstileToken).toBe("current-token");
});

it("inspects with the tier raw limit and invites anonymous users to sign in before preparing or uploading", async () => {
  const { api, upload, scrubber } = fakes();
  const message = "This trace is larger than the 50 MB limit for uncompressed traces.";
  scrubber.inspect.mockImplementation(() => ({
    promise: Promise.reject(new ScrubberClientError("DECOMPRESSION_LIMIT_EXCEEDED", message)),
    cancel() {},
  }));
  view = await render(anonMe, { api, scrubber });
  expect(scrubber.inspect.mock.calls[0]?.[2]).toBe(anonMe.limits.maxRawBytes);
  expect(view.container.textContent).toContain(message);
  expect(view.container.textContent).toContain("Sign in for free to upload traces up to 200 MB.");
  expect(button("Sign in for free")).not.toBeNull();
  expect(button("Try again")).toBeNull();
  expect(scrubber.prepare).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
});

it("keeps one verification widget above the privacy row and removes it when a file fails for good", async () => {
  const { api, scrubber } = fakes();
  let fail: (error: Error) => void = () => {};
  scrubber.prepare.mockReturnValue({
    promise: new Promise((_, reject) => {
      fail = reject;
    }),
    cancel() {},
  });
  widgetMounts = 0;
  view = await render(anonMe, { api, scrubber, Turnstile: SilentTurnstile });
  const position = view
    .byTestId("widget")
    ?.compareDocumentPosition(view.byTestId("privacy-change") as HTMLElement);
  expect(position).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(widgetMounts).toBe(1);
  await act(async () => fail(new ScrubberClientError("INVALID_GZIP", "bad file")));
  expect(view.byTestId("widget")).toBeNull();
  expect(widgetMounts).toBe(1);
});

it("moves focus to the result and back to the file picker when the focused control disappears", async () => {
  const { api, upload, scrubber } = fakes();
  upload.mockRejectedValue(new Error("Network unavailable"));
  view = await render(anonMe, { api, scrubber });
  expect(document.activeElement?.getAttribute("tabindex")).toBe("-1");
  expect(document.activeElement?.textContent).toContain("Upload couldn't finish");
  button("Choose another file")?.focus();
  await click(button("Choose another file"));
  expect(document.activeElement).toBe(view.byTestId("dropzone-input"));
});

it("offers a reload when the scrubber worker fails and starts a new worker on retry", async () => {
  const workers: FakeWorker[] = [];
  class FakeWorker implements WorkerLike {
    onError = () => {};
    messages: ScrubberRequest[] = [];
    terminate = vi.fn();
    constructor() {
      workers.push(this);
    }
    postMessage(message: ScrubberRequest) {
      this.messages.push(message);
    }
    addEventListener(type: "message" | "error", listener: (event: never) => void) {
      if (type === "error") this.onError = listener as () => void;
    }
  }
  vi.stubGlobal("Worker", FakeWorker);
  view = await render(userMe, { api: fakes().api });
  expect(view.byTestId("upload-progress")?.textContent).toContain("Checking trace");
  await act(async () => workers[0]?.onError());
  expect(view.container.textContent).toContain("This page may be out of date. Please reload it");
  expect(button("Reload page")).not.toBeNull();
  expect(workers[0]?.terminate).toHaveBeenCalled();
  await click(button("Try again"));
  expect(workers).toHaveLength(2);
  expect(workers[1]?.messages[0]?.type).toBe("INSPECT");
  // Leave no shared fake worker behind.
  await act(async () => workers[1]?.onError());
});

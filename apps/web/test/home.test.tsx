import { act } from "react";
import { Outlet } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { LayoutContext } from "../src/components/Layout";
import { api } from "../src/lib/api";
import { SessionProvider } from "../src/lib/session";
import { HomePage } from "../src/pages/Home";
import { anonMe } from "./fixtures";
import { click, flush, type Rendered, renderDataRouter } from "./render";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const context: LayoutContext = { openSignIn() {}, setImmersive() {} };
function renderHome() {
  return renderDataRouter([
    {
      element: (
        <SessionProvider>
          <Outlet context={context} />
        </SessionProvider>
      ),
      children: [{ path: "/", element: <HomePage /> }],
    },
  ]);
}

async function drag(type: "dragover" | "drop", target: Element | null | undefined, files: File[]) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { dataTransfer: { files, types: ["Files"], dropEffect: "copy" } });
  await act(async () => {
    target?.dispatchEvent(event);
  });
  return event;
}

it("keeps a dropped file when the session request fails and continues with it after a retry", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal(
    "Worker",
    class {
      postMessage = postMessage;
      addEventListener() {}
    },
  );
  const me = vi.spyOn(api, "me").mockRejectedValue(new TypeError("Failed to fetch"));
  view = await renderHome();
  await flush();
  const file = new File(["{}"], "trace.json");
  await drag("drop", view.byTestId("dropzone-input")?.closest("label"), [file]);
  expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("couldn't reach the server");
  expect(document.activeElement?.getAttribute("tabindex")).toBe("-1");
  me.mockResolvedValue(anonMe);
  const retry = Array.from(view.container.querySelectorAll("button")).find(
    (button) => button.textContent === "Try again",
  );
  await click(retry ?? null);
  await flush();
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "INSPECT", file }));
});

it("refuses several files and blocks drops outside the drop area", async () => {
  vi.spyOn(api, "me").mockResolvedValue(anonMe);
  view = await renderHome();
  await flush();
  const file = new File(["{}"], "trace.json");
  const dropzone = view.byTestId("dropzone-input")?.closest("label");
  await drag("drop", dropzone, [file, file]);
  expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("Only one trace");
  expect(view.byTestId("dropzone-input")).not.toBeNull();
  const heading = view.container.querySelector("h1");
  expect((await drag("dragover", heading, [file])).defaultPrevented).toBe(true);
  expect((await drag("drop", heading, [file])).defaultPrevented).toBe(true);
});

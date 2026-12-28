import { act, useState } from "react";
import { afterEach, expect, it } from "vitest";
import { PrivacySettings } from "../src/components/PrivacySettings";
import { DEFAULT_PRIVACY_OPTIONS } from "../src/lib/prepare";
import { click, type Rendered, render } from "./render";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
});

function PrivacyHarness({ anonymous = false }: { anonymous?: boolean }) {
  const [options, setOptions] = useState(DEFAULT_PRIVACY_OPTIONS);
  return (
    <>
      <button type="button" data-testid="outside">
        Outside
      </button>
      <PrivacySettings options={options} onChange={setOptions} anonymous={anonymous} disabled={false} />
    </>
  );
}

it("explains mandatory scrubbing and disables changes for anonymous uploads", async () => {
  view = await render(<PrivacyHarness anonymous />);
  const trigger = view.byTestId("privacy-change");
  expect(trigger?.getAttribute("aria-disabled")).toBe("true");
  await click(trigger);
  expect(view.container.querySelector('[role="tooltip"]:not([hidden])')?.textContent).toContain(
    "Sign in for free",
  );
  expect(view.container.querySelector('[role="dialog"]')).toBeNull();
  expect(view.container.textContent).toContain("Anonymous uploads require scrubbing");
});

it("shows privacy switches in a dismissible popover and returns focus to its trigger", async () => {
  view = await render(<PrivacyHarness />);
  const trigger = view.byTestId("privacy-change");
  expect(trigger?.getAttribute("aria-expanded")).toBe("false");
  expect(view.container.textContent).not.toContain("are not scrubbed");
  await click(trigger);
  expect(view.container.textContent).toContain("exception messages and custom events are not scrubbed");
  const panel = view.container.querySelector('[role="dialog"]');
  expect(panel?.id).toBe(trigger?.getAttribute("aria-controls"));
  expect(document.activeElement).toBe(panel);
  await click(view.byTestId("strip-source"));
  expect(view.container.textContent).toContain("source code kept");
  await act(async () => {
    panel?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(view.container.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  await click(trigger);
  await act(async () => {
    view?.byTestId("outside")?.dispatchEvent(new Event("click", { bubbles: true }));
  });
  expect(view.container.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  await click(trigger);
  await click(trigger);
  expect(trigger?.getAttribute("aria-expanded")).toBe("false");
});

it("shows not scrubbed when both privacy switches are off", async () => {
  view = await render(<PrivacyHarness />);
  await click(view.byTestId("privacy-change"));
  await click(view.byTestId("strip-source"));
  await click(view.byTestId("anonymize-paths"));
  expect(view.container.textContent).toContain("Not scrubbed · source code kept · paths kept");
  expect(view.container.textContent).not.toContain("Scrubbed ·");
});

it("hides the scrubbing switches in unmodified mode and keeps their values", async () => {
  view = await render(<PrivacyHarness anonymous={false} />);
  await click(view.byTestId("privacy-change"));
  await click(view.byTestId("strip-source"));
  await click(view.byTestId("mode-unmodified"));
  expect(view.container.textContent).toContain("Unmodified · private");
  expect(view.container.textContent).toContain("The trace is uploaded as-is and kept private.");
  expect(view.byTestId("strip-source")).toBeNull();
  expect(view.byTestId("anonymize-paths")).toBeNull();
  await click(view.byTestId("mode-scrub"));
  expect((view.byTestId("strip-source") as HTMLInputElement).checked).toBe(false);
  expect((view.byTestId("anonymize-paths") as HTMLInputElement).checked).toBe(true);
});

import type { AbuseReportView, AdminOverviewResponse } from "@vt/contracts";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CopyField } from "../src/components/ui";
import { api } from "../src/lib/api";
import { SessionProvider } from "../src/lib/session";
import { AdminPage } from "../src/pages/Admin";
import { SettingsPage } from "../src/pages/Settings";
import { userMe } from "./fixtures";
import { click, type Rendered, render } from "./render";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("resets account deletion confirmation and error after closing", async () => {
  vi.spyOn(api, "deleteMe").mockRejectedValue(new Error("failed"));
  view = await render(
    <SessionProvider initial={userMe}>
      <SettingsPage />
    </SessionProvider>,
  );
  await click(view.byTestId("delete-account"));
  const input = view.container.querySelector('input[aria-label="Type delete to confirm"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "delete");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    view?.container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(view.container.querySelector('[role="alert"]')).not.toBeNull();
  await click(
    Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Cancel") ?? null,
  );
  await click(view.byTestId("delete-account"));
  expect(
    (view.container.querySelector('input[aria-label="Type delete to confirm"]') as HTMLInputElement).value,
  ).toBe("");
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
  expect((view.container.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
});

it("only reports a successful clipboard write and selects text on failure", async () => {
  const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  view = await render(<CopyField label="Link" value="https://example.test" />);
  const input = view.container.querySelector("input");
  await click(view.container.querySelector("button"));
  expect(view.container.textContent).toContain("Press Ctrl+C / ⌘C to copy");
  expect(view.container.textContent).not.toContain("Copied");
  expect(document.activeElement).toBe(input);
  expect(input?.selectionStart).toBe(0);
  expect(input?.selectionEnd).toBe(input?.value.length);
  await click(view.container.querySelector("button"));
  expect(view.container.textContent).toContain("Copied");
});

it("offers moderation actions only for eligible trace states and owners", async () => {
  const overview: AdminOverviewResponse = {
    users: { total: 0, new24h: 0, new7d: 0, new30d: 0 },
    traces: { active: 0, pending: 0, quarantined: 0, pendingPurge: 0 },
    storage: { totalBytes: 0, anonBytes: 0, registeredBytes: 0, maxBytes: 1 },
    guardrail: { mode: "auto", tripped: false, maxStorageGb: 1, maxDailyUploads: 1 },
    topUsers: [],
    analytics30d: null,
    lastReconcile: null,
  };
  const base: AbuseReportView = {
    id: "",
    traceId: "trace",
    traceState: "active",
    traceSha256: null,
    traceOwnerId: "owner",
    reason: "spam",
    details: "",
    status: "open",
    createdAt: 0,
  };
  vi.spyOn(api.admin, "overview").mockResolvedValue(overview);
  vi.spyOn(api.admin, "reports").mockResolvedValue({
    items: [
      { ...base, id: "active" },
      { ...base, id: "quarantined", traceState: "quarantined" },
      { ...base, id: "anonymous", traceState: "quarantined", traceOwnerId: null },
      { ...base, id: "gone", traceState: null },
      { ...base, id: "resolved", traceState: null, status: "dismissed" },
    ],
  });
  view = await render(<AdminPage />);
  const rows = Array.from(view.container.querySelectorAll('[data-testid="abuse-report"]'));
  expect(rows.map((row) => Array.from(row.querySelectorAll("button")).map((b) => b.textContent))).toEqual([
    ["Quarantine", "Takedown", "Dismiss"],
    ["Restore", "Takedown", "Dismiss"],
    ["Takedown", "Dismiss"],
    ["Dismiss"],
    [],
  ]);
});

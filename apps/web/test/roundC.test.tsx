import { type AbuseReportView, type AdminOverviewResponse, ApiClientError } from "@vt/contracts";
import { act } from "react";
import { Navigate } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { CopyField } from "../src/components/ui";
import { api } from "../src/lib/api";
import { SessionProvider } from "../src/lib/session";
import { AdminPage } from "../src/pages/Admin";
import { SettingsPage } from "../src/pages/Settings";
import { ShareViewPage } from "../src/pages/ShareView";
import { TraceViewPage } from "../src/pages/TraceView";
import { adminMe, traceItem, userMe } from "./fixtures";
import { click, type Rendered, render, renderDataRouter } from "./render";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["metadata", "ticket"])("shows a way back when trace %s is not found", async (failedRequest) => {
  const notFound = new ApiClientError({ status: 404, code: "NOT_FOUND", message: "Trace not found" });
  const getTrace = vi.spyOn(api, "getTrace");
  const mintTicket = vi.spyOn(api, "mintTicket");
  if (failedRequest === "metadata") getTrace.mockRejectedValue(notFound);
  else getTrace.mockResolvedValue({ trace: traceItem(), viewCount: null });
  if (failedRequest === "ticket") mintTicket.mockRejectedValue(notFound);
  else
    mintTicket.mockResolvedValue({
      viewUrl: "https://viewer.example/t",
      downloadUrl: "https://viewer.example/dl",
      expiresAt: 1,
    });

  view = await renderDataRouter([
    { path: "/", element: <Navigate to="/t/missing" replace /> },
    {
      path: "/t/:id",
      element: (
        <SessionProvider initial={userMe}>
          <TraceViewPage />
        </SessionProvider>
      ),
    },
    { path: "/dashboard", element: <p>Dashboard</p> },
  ]);

  expect(getTrace).toHaveBeenCalledWith("missing");
  expect(mintTicket).toHaveBeenCalledWith("missing");
  expect(view.container.querySelector("h1")?.textContent).toBe("Trace unavailable");
  expect(view.container.querySelector('a[href="/"]')?.textContent).toContain("viztracer.dev");
  expect(view.container.textContent).toContain(
    "Not found — it may have expired, been deleted, or the link was revoked.",
  );
  const back = view.container.querySelector('a[href="/dashboard"]');
  expect(back?.textContent).toBe("Back to dashboard");
  await click(back);
  expect(view.container.textContent).toContain("Dashboard");
});

it("keeps the unavailable shared trace state and home link", async () => {
  const getShare = vi
    .spyOn(api, "getShare")
    .mockRejectedValue(new ApiClientError({ status: 404, code: "NOT_FOUND", message: "Trace not found" }));
  view = await renderDataRouter([
    { path: "/", element: <Navigate to="/s/missing" replace /> },
    { path: "/s/:token", element: <ShareViewPage /> },
  ]);

  expect(getShare).toHaveBeenCalledWith("missing");
  expect(view.container.querySelector("h1")?.textContent).toBe("Trace unavailable");
  expect(view.container.textContent).toContain(
    "Not found — it may have expired, been deleted, or the link was revoked.",
  );
  const homeLinks = Array.from(view.container.querySelectorAll('a[href="/"]'));
  expect(view.container.textContent).not.toContain("Try again");
  expect(homeLinks.map((link) => link.textContent?.trim())).toEqual(["viztracer.dev", "Back home"]);
});

it.each(["/s/token", "/t/trace"])(
  "offers a retry when %s fails to load, then names the tab",
  async (path) => {
    const trace = traceItem({ title: "slow import" });
    const urls = {
      viewUrl: "https://viewer.example/t",
      downloadUrl: "https://viewer.example/dl",
      expiresAt: 1,
    };
    const offline = new TypeError("Failed to fetch");
    vi.spyOn(api, "getShare")
      .mockRejectedValueOnce(offline)
      .mockResolvedValue({ trace: { ...trace, hasDeleteToken: false }, ...urls });
    vi.spyOn(api, "getTrace").mockRejectedValueOnce(offline).mockResolvedValue({ trace, viewCount: null });
    vi.spyOn(api, "mintTicket").mockResolvedValue(urls);
    view = await renderDataRouter([
      { path: "/", element: <Navigate to={path} replace /> },
      { path: "/s/:token", element: <ShareViewPage /> },
      {
        path: "/t/:id",
        element: (
          <SessionProvider initial={userMe}>
            <TraceViewPage />
          </SessionProvider>
        ),
      },
    ]);
    expect(view.container.querySelector("h1")?.textContent).toBe("Couldn't load this trace");
    expect(view.container.textContent).toContain("Check your connection and try again.");
    expect(document.title).toBe("Couldn't load this trace - viztracer.dev");
    await click(
      Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Try again") ??
        null,
    );
    expect(view.byTestId("trace-title")?.textContent).toBe("slow import");
    expect(document.title).toBe("slow import - viztracer.dev");
  },
);

it("resets account deletion confirmation and error after closing", async () => {
  vi.spyOn(api, "listTokens").mockResolvedValue({ items: [] });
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

it("deletes only the displayed account, and deletes nothing after an account switch in another tab", async () => {
  vi.spyOn(api, "listTokens").mockResolvedValue({ items: [] });
  vi.spyOn(api, "me").mockResolvedValue(userMe);
  const deleteMe = vi.spyOn(api, "deleteMe").mockRejectedValue(
    new ApiClientError({
      status: 403,
      code: "FORBIDDEN",
      message: "You are signed in as a different account",
      details: { reason: "account_mismatch" },
    }),
  );
  view = await render(
    <SessionProvider initial={userMe}>
      <SettingsPage />
    </SessionProvider>,
  );
  await click(view.byTestId("delete-account"));
  expect(view.container.querySelector("form")?.textContent).toContain(userMe.user?.email);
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
  expect(deleteMe).toHaveBeenCalledWith(userMe.user?.id);
  expect(view.container.querySelector('input[aria-label="Type delete to confirm"]')).toBeNull();
  expect(view.container.textContent).toContain("nothing was changed");
});

it("a confirmation typed for one account is gone the moment another account is displayed", async () => {
  vi.spyOn(api, "listTokens").mockResolvedValue({ items: [] });
  const other = {
    ...userMe,
    user: userMe.user && { ...userMe.user, id: "user_2", email: "bob@example.com" },
  };
  vi.spyOn(api, "me").mockResolvedValue(other);
  const deleteMe = vi.spyOn(api, "deleteMe").mockResolvedValue(undefined);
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
  // The tab is shown again after signing in as someone else elsewhere: the session is re-read.
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await act(async () => {});
  expect(view.container.textContent).toContain("bob@example.com");
  expect(view.container.querySelector('input[aria-label="Type delete to confirm"]')).toBeNull();
  expect(deleteMe).not.toHaveBeenCalled();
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
    storage: { totalBytes: 0, anonBytes: 0, registeredBytes: 0, proBytes: 0, maxBytes: 1 },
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
      { ...base, id: "deleted", traceState: "deleted" },
      { ...base, id: "gone", traceState: null },
      { ...base, id: "resolved", traceState: null, status: "dismissed" },
    ],
  });
  view = await render(
    <SessionProvider initial={userMe}>
      <AdminPage />
    </SessionProvider>,
  );
  const rows = Array.from(view.container.querySelectorAll('[data-testid="abuse-report"]'));
  expect(rows.map((row) => Array.from(row.querySelectorAll("button")).map((b) => b.textContent))).toEqual([
    ["Quarantine", "Takedown", "Dismiss"],
    ["Restore", "Takedown", "Dismiss"],
    ["Takedown", "Dismiss"],
    ["Takedown", "Dismiss"],
    ["Dismiss"],
    [],
  ]);
});

it("shows the user status and only the action that applies in Top storage users", async () => {
  const overview: AdminOverviewResponse = {
    users: { total: 3, new24h: 0, new7d: 0, new30d: 3 },
    traces: { active: 0, pending: 0, quarantined: 0, pendingPurge: 0 },
    storage: { totalBytes: 600, anonBytes: 0, registeredBytes: 600, proBytes: 0, maxBytes: 1 },
    guardrail: { mode: "auto", tripped: false, maxStorageGb: 1, maxDailyUploads: 1 },
    topUsers: [
      { userId: "user_1", email: "alice@example.com", usedBytes: 300, traceCount: 3, status: "active" },
      { userId: "usr_active", email: "active@example.com", usedBytes: 200, traceCount: 2, status: "active" },
      { userId: "usr_susp", email: "susp@example.com", usedBytes: 100, traceCount: 1, status: "suspended" },
    ],
    analytics30d: null,
    lastReconcile: null,
  };
  vi.spyOn(api.admin, "overview").mockResolvedValue(overview);
  vi.spyOn(api.admin, "reports").mockResolvedValue({ items: [] });
  view = await render(
    <SessionProvider initial={adminMe}>
      <AdminPage />
    </SessionProvider>,
  );
  const rows = Array.from(view.container.querySelectorAll("tbody tr"));
  expect(rows).toHaveLength(3);
  const rowText = (i: number) => rows[i]?.textContent ?? "";
  const rowButtons = (i: number) =>
    Array.from(rows[i]?.querySelectorAll("button") ?? []).map((b) => b.textContent);
  // The signed-in admin's own row: no actions.
  expect(rowText(0)).toContain("alice@example.com");
  expect(rowText(0)).toContain("active");
  expect(rowButtons(0)).toEqual([]);
  // An active user: Suspend only.
  expect(rowText(1)).toContain("active@example.com");
  expect(rowText(1)).toContain("active");
  expect(rowButtons(1)).toEqual(["Suspend"]);
  // A suspended user: Unsuspend only.
  expect(rowText(2)).toContain("susp@example.com");
  expect(rowText(2)).toContain("suspended");
  expect(rowButtons(2)).toEqual(["Unsuspend"]);
});

it.each([true, false])(
  "offers Delete on a share page only with a delete token (%s)",
  async (hasDeleteToken) => {
    const { id, title, description, compressedBytes, hasSourceCode, summary, expiresAt, createdAt } =
      traceItem();
    vi.spyOn(api, "getShare").mockResolvedValue({
      trace: {
        id,
        title,
        description,
        compressedBytes,
        hasSourceCode,
        summary,
        expiresAt,
        createdAt,
        hasDeleteToken,
      },
      viewUrl: "https://viewer.example/t",
      downloadUrl: "https://viewer.example/dl",
      expiresAt: 1,
    });
    view = await renderDataRouter([
      { path: "/", element: <Navigate to="/s/token" replace /> },
      { path: "/s/:token", element: <ShareViewPage /> },
    ]);
    expect(view.byTestId("report-button")).not.toBeNull();
    expect(view.container.querySelector('button[aria-label="Delete"]') !== null).toBe(hasDeleteToken);
  },
);

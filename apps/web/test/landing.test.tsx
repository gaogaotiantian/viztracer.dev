import { TIER_LIMITS } from "@vt/contracts";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Layout } from "../src/components/Layout";
import { SignInButtons } from "../src/components/SignInButtons";
import * as auth from "../src/lib/auth";
import { formatBytes } from "../src/lib/format";
import { SessionProvider } from "../src/lib/session";
import { AboutPage } from "../src/pages/About";
import { anonMe, userMe } from "./fixtures";
import { click, flush, type Rendered, render, renderDataRouter } from "./render";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.restoreAllMocks();
});

it("opens the header sign-in dialog with provider choices and working legal links", async () => {
  view = await renderDataRouter([
    {
      element: (
        <SessionProvider initial={anonMe}>
          <Layout />
        </SessionProvider>
      ),
      children: [
        { path: "/", element: <p>Home</p> },
        { path: "/legal/privacy", element: <p>Privacy policy page</p> },
      ],
    },
  ]);
  await click(view.container.querySelector('button[aria-haspopup="dialog"]'));
  const dialog = view.container.querySelector("dialog");
  expect(dialog?.textContent).toContain("keep traces private");
  for (const provider of ["GitHub", "Google", "Microsoft"]) {
    const button = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (element) => element.textContent === `Sign in with ${provider}`,
    );
    expect(button).toBeDefined();
    expect(button?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  }
  expect(dialog?.querySelector('a[href="/legal/terms"]')).not.toBeNull();
  await click(dialog?.querySelector('a[href="/legal/privacy"]') ?? null);
  expect(view.container.querySelector("dialog")).toBeNull();
  expect(view.container.textContent).toContain("Privacy policy page");
});

it("opens the phone account menu, closes it on Escape and returns focus to its button", async () => {
  view = await renderDataRouter([
    {
      element: (
        <SessionProvider initial={userMe}>
          <Layout />
        </SessionProvider>
      ),
      children: [{ path: "/", element: <p>Home</p> }],
    },
  ]);
  const button = view.container.querySelector<HTMLButtonElement>('button[aria-label="Account menu"]');
  expect(button?.getAttribute("aria-expanded")).toBe("false");
  await click(button);
  const menu = view.container.querySelector('nav[aria-label="Account"]');
  expect(menu?.textContent).toContain("Dashboard");
  expect(menu?.textContent).toContain("Sign out");
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(view.container.querySelector('nav[aria-label="Account"]')).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("preserves the sign-in callback and displays provider errors", async () => {
  const signIn = vi.spyOn(auth, "signIn").mockRejectedValue(new Error("Unable to sign in"));
  view = await render(<SignInButtons callbackURL="/settings" />);
  await click(view.byTestId("sign-in-github"));
  await flush();
  expect(signIn).toHaveBeenCalledWith("github", "/settings");
  expect(view.container.querySelector('[role="alert"]')?.textContent).toBe("Unable to sign in");
});

it("shows both contract-defined tiers on How it works without a session", async () => {
  view = await render(<AboutPage />);
  for (const [label, limits] of [
    ["Account", TIER_LIMITS.free],
    ["Anonymous", TIER_LIMITS.anonymous],
  ] as const) {
    const heading = Array.from(view.container.querySelectorAll("h3")).find(
      (element) => element.textContent === label,
    );
    const column = heading?.parentElement;
    expect(column?.textContent).toContain(`Traces up to ${formatBytes(limits.maxRawBytes)} uncompressed`);
    expect(column?.textContent).toContain(`${limits.retentionDays}-day`);
  }
  expect(view.container.textContent).toContain(`up to ${TIER_LIMITS.free.maxStoredTraces} traces`);
  expect(view.container.textContent).toContain("VizTracer ≥ 2.0.0");
  expect(view.container.textContent).toContain("uploaded unmodified to a private account");
});

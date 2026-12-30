import { approxRawBytes, SPONSORS_URL, TIER_LIMITS } from "@vt/contracts";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Layout } from "../src/components/Layout";
import { SignInButtons } from "../src/components/SignInButtons";
import * as auth from "../src/lib/auth";
import { formatBytes } from "../src/lib/format";
import { SessionProvider } from "../src/lib/session";
import { AboutPage } from "../src/pages/About";
import { PlansPage } from "../src/pages/Plans";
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
  expect(view.container.querySelector('header a[href="/dashboard"]')).toBeNull();
  await click(view.container.querySelector('button[aria-haspopup="dialog"]'));
  const dialog = view.container.querySelector("dialog");
  expect(dialog?.textContent).toContain("keep traces private");
  expect(dialog?.querySelector('[data-testid="sign-in-microsoft"]')).toBeNull();
  for (const provider of ["GitHub", "Google"]) {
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

it("puts Dashboard first in both signed-in menus and restores focus on Escape", async () => {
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
  const main = view.container.querySelector('nav[aria-label="Main"]');
  expect(main?.querySelector("a")?.getAttribute("href")).toBe("/dashboard");
  const button = view.container.querySelector<HTMLButtonElement>('button[aria-label="Account menu"]');
  expect(button?.getAttribute("aria-expanded")).toBe("false");
  await click(button);
  const menu = view.container.querySelector('nav[aria-label="Account"]');
  expect(menu?.querySelector("a")?.getAttribute("href")).toBe("/dashboard");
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

it("asks the provider to return failures to the same page and shows a fixed message for them", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 500 }));
  window.history.replaceState(null, "", "/settings?error=access_denied&error_description=Call+this+number");
  try {
    view = await render(<SignInButtons callbackURL="/settings" />);
  } finally {
    window.history.replaceState(null, "", "/");
  }
  expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
    "Sign-in didn't complete. Please try again.",
  );
  await click(view.byTestId("sign-in-github"));
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    provider: "github",
    callbackURL: "/settings",
    errorCallbackURL: "/settings",
  });
});

it("links from How it works to the public plan comparison and sign-in dialog", async () => {
  view = await renderDataRouter([
    {
      element: (
        <SessionProvider initial={anonMe}>
          <Layout />
        </SessionProvider>
      ),
      children: [
        { path: "/", element: <AboutPage /> },
        { path: "/plans", element: <PlansPage /> },
      ],
    },
  ]);
  expect(view.container.textContent).toContain("VizTracer ≥ 2.0.0");
  expect(view.container.textContent).toContain("uploaded unmodified to a private account");
  expect(view.container.textContent).not.toContain(formatBytes(approxRawBytes(TIER_LIMITS.free)));
  await click(view.container.querySelector('main a[href="/plans"]'));
  for (const [label, limits] of [
    ["Free account", TIER_LIMITS.free],
    ["Anonymous", TIER_LIMITS.anonymous],
  ] as const) {
    const card = Array.from(view.container.querySelectorAll("section")).find(
      (section) => section.querySelector("h2")?.textContent === label,
    );
    expect(card?.textContent).toContain(`~${formatBytes(approxRawBytes(limits))}`);
    expect(card?.textContent).toContain(formatBytes(limits.maxCompressedBytes));
    expect(card?.textContent).toContain(`${limits.retentionDays} days`);
  }
  const pro = Array.from(view.container.querySelectorAll("section")).find(
    (section) => section.querySelector("h2")?.textContent === "Pro",
  );
  expect(pro?.textContent).toContain("Forever");
  expect(pro?.textContent).toContain(`Up to ${TIER_LIMITS.pro.maxStoredTraces} traces`);
  expect(pro?.querySelector("a")?.getAttribute("href")).toBe(SPONSORS_URL);
  expect(view.container.textContent).toContain(`Up to ${TIER_LIMITS.free.maxStoredTraces} traces`);
  await click(view.container.querySelector('main button[aria-haspopup="dialog"]'));
  expect(view.container.querySelector("dialog")).not.toBeNull();
});

it("explains when a sign-in provider has not been configured", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ code: "PROVIDER_NOT_FOUND" }, { status: 404 }),
  );
  view = await render(<SignInButtons />);
  await click(view.byTestId("sign-in-github"));
  await flush();
  expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
    "GitHub sign-in hasn't been set up on this site yet.",
  );
});

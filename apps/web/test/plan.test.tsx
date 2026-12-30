import { type MeResponse, TIER_LIMITS } from "@vt/contracts";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { SessionProvider } from "../src/lib/session";
import { DashboardPage } from "../src/pages/Dashboard";
import { SettingsPage } from "../src/pages/Settings";
import { traceItem, userMe } from "./fixtures";
import { click, flush, type Rendered, render } from "./render";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The dashboard loads its list after a short debounce. */
async function loaded() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
}

function me(user: Partial<NonNullable<MeResponse["user"]>>, rest: Partial<MeResponse> = {}): MeResponse {
  return { ...userMe, user: userMe.user && { ...userMe.user, ...user }, ...rest };
}
const proMe = me(
  { tier: "pro", tierSource: "github_sponsors", tierVerifiedAt: Date.now(), githubLinked: true },
  { limits: TIER_LIMITS.pro },
);

it("Settings walks a Free account to Pro: connect GitHub first, then check the sponsorship", async () => {
  vi.spyOn(api, "listTokens").mockResolvedValue({ items: [] });
  const fetchMock = vi.fn(async () => Response.json({ url: "https://github.com/login/oauth/authorize?x=1" }));
  vi.stubGlobal("fetch", fetchMock);
  const assign = vi.fn();
  vi.stubGlobal("location", { ...window.location, assign });
  view = await render(
    <SessionProvider initial={userMe}>
      <SettingsPage />
    </SessionProvider>,
  );
  const plan = () => view?.byTestId("plan");
  expect(plan()?.textContent).toContain("Free");
  expect(view.byTestId("check-pro")).toBeNull();
  await click(plan()?.querySelector("button") ?? null);
  // The link is bound to the account this page shows.
  expect(fetchMock).toHaveBeenCalledWith(
    `/api/auth/link-social?userId=${userMe.user?.id}`,
    expect.objectContaining({
      method: "POST",
      body: expect.stringMatching(/"provider":"github".*settings\?github=connected/),
    }),
  );
  expect(assign).toHaveBeenCalledWith("https://github.com/login/oauth/authorize?x=1");
  view.unmount();

  const refreshEntitlements = vi
    .spyOn(api, "refreshEntitlements")
    .mockResolvedValueOnce({ status: "checked", tier: "free" })
    .mockResolvedValueOnce({ status: "checked", tier: "pro" });
  const linked = me({ githubLinked: true });
  const session = vi.spyOn(api, "me").mockResolvedValueOnce(linked).mockResolvedValue(proMe);
  view = await render(
    <SessionProvider initial={linked}>
      <SettingsPage />
    </SessionProvider>,
  );
  await click(view.byTestId("check-pro"));
  await flush();
  expect(plan()?.textContent).toContain("No sponsorship of $7 a month or more was found");
  expect(
    plan()?.querySelector('a[href="https://github.com/gaogaotiantian/viztracer.dev/issues"]'),
  ).not.toBeNull();
  await click(view.byTestId("check-pro"));
  await flush();
  expect(refreshEntitlements).toHaveBeenCalledTimes(2);
  expect(session).toHaveBeenCalledTimes(2);
  expect(plan()?.textContent).toContain("Pro · through GitHub Sponsors");
  expect(plan()?.textContent).toContain("never expire");
  expect(view.byTestId("check-pro")).toBeNull();
});

it("the dashboard shows Pro traces as never expiring, and explains an account left over the Free limits", async () => {
  const listTraces = vi
    .spyOn(api, "listTraces")
    .mockResolvedValue({ items: [traceItem({ expiresAt: null })], nextCursor: null });
  view = await render(
    <SessionProvider initial={proMe}>
      <DashboardPage />
    </SessionProvider>,
  );
  await loaded();
  expect(listTraces).toHaveBeenCalled();
  expect(view.container.querySelector("tbody")?.textContent).toContain("Never");
  expect(view.container.querySelector("tbody")?.textContent).not.toContain("Extend");
  expect(view.byTestId("quota-meter")?.textContent).toContain("never expire");
  // Storage is shown as usage only: its limit is a safety cap users never see.
  expect(view.byTestId("quota-meter")?.textContent).toMatch(/Storage used: [\d.]+ [KMG]?BTraces:/);
  expect(view.container.textContent).not.toContain("over the Free limits");
  view.unmount();

  // After the sponsorship ended: still holding more than Free allows.
  const over = me(
    {},
    { usage: { usedBytes: 1, traceCount: (TIER_LIMITS.free.maxStoredTraces ?? 0) + 1, dailyUploadsUsed: 0 } },
  );
  view = await render(
    <SessionProvider initial={over}>
      <DashboardPage />
    </SessionProvider>,
  );
  await loaded();
  expect(view.container.textContent).toContain("over the Free limits");
});

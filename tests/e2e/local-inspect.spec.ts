// PLAN §17.1 E2E rows 1b, 2b, 3 (local /embed inspect). These depend on M4's /embed bridge.
import { e2eTrace } from "./support/fixture";
import { VIEWER_ORIGIN } from "./support/stack";
import { expect, test } from "./support/test";
import {
  clickPythonSlice,
  dropTrace,
  perfettoFrame,
  SOURCE_PANEL,
  stubTurnstile,
  VIEWER_SANDBOX,
} from "./support/ui";

const TRACE = e2eTrace();

// The subset of the Cache Storage API this spec evaluates inside the /embed frame (the DOM lib is not loaded here).
declare const caches: {
  has(name: string): Promise<boolean>;
  open(name: string): Promise<{ keys(): Promise<unknown[]> }>;
};

async function inspectLocally(page: import("@playwright/test").Page): Promise<void> {
  await dropTrace(page, TRACE);
  await page.getByTestId("inspect-button").click();
  await expect(page.getByTestId("local-viewer-iframe")).toHaveAttribute("sandbox", VIEWER_SANDBOX);
}

test.describe("local zero-upload inspect (/embed)", () => {
  test("header sign-in opens provider choices without leaving the local viewer", async ({ page }) => {
    await inspectLocally(page);
    const signIn = page.getByRole("button", { name: "Sign in", exact: true });
    await signIn.click();
    const dialog = page.getByRole("dialog", { name: "Sign in" });
    for (const provider of ["GitHub", "Google", "Microsoft"]) {
      await expect(dialog.getByRole("button", { name: `Sign in with ${provider}` })).toBeVisible();
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(signIn).toBeFocused();
    await expect(page.getByTestId("local-viewer-iframe")).toBeVisible();
  });

  test("@smoke @m4 inspect locally renders Python source with zero uploads and zero external requests", async ({
    page,
    watch,
  }) => {
    await inspectLocally(page);
    const frame = await perfettoFrame(page);
    expect(await clickPythonSlice(page, frame)).toMatch(SOURCE_PANEL);

    expect(watch.appRequests.filter((req) => req.url.includes("/api/v1/uploads"))).toEqual([]);
    expect(watch.externalUrls()).toEqual([]);
  });

  test("@m4 local inspect leaves no cached_traces entries on the viewer origin", async ({ page }) => {
    await inspectLocally(page);
    const frame = await perfettoFrame(page);
    expect(await clickPythonSlice(page, frame)).toMatch(SOURCE_PANEL);

    const embed = page.frames().find((f) => f.url().startsWith(`${VIEWER_ORIGIN}/embed`));
    if (!embed) throw new Error("the /embed frame is missing");
    const entries = await embed.evaluate(async () => {
      if (!(await caches.has("cached_traces"))) return 0;
      const cache = await caches.open("cached_traces");
      return (await cache.keys()).length;
    });
    expect(entries).toBe(0);
  });

  test("an in-flight upload keeps background Back inert and preserves the delete token", async ({ page }) => {
    let release = () => {};
    let markStarted = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    await page.route("**/api/v1/uploads", async (route) => {
      markStarted();
      await gate;
      await route.continue();
    });
    await stubTurnstile(page);
    await inspectLocally(page);
    const back = page.locator("button").filter({ hasText: /^Back$/ });
    await page.getByTestId("upload-button").click();
    await expect(page.getByTestId("scrub-confirm")).toBeEnabled();
    await page.getByTestId("scrub-confirm").click();
    try {
      await started;
      await expect(page.getByText("Uploading", { exact: true })).toBeVisible();
      await back.focus();
      await expect(back).not.toBeFocused();
      await page.keyboard.press("Enter");
      const box = await back.boundingBox();
      if (!box) throw new Error("Back button is missing");
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect(page.getByTestId("local-viewer-iframe")).toBeVisible();
      await expect(page.getByTestId("scrub-modal")).toBeVisible();
    } finally {
      release();
    }
    await expect(page.getByTestId("upload-done")).toBeVisible({ timeout: 120_000 });
    await expect(page.getByTestId("delete-token")).not.toBeEmpty();
  });
});

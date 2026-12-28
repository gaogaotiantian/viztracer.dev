// PLAN §17.1 E2E rows 1b, 2b, 3 (local /embed inspect). These depend on M4's /embed bridge.
import { writeFile } from "node:fs/promises";
import { errors } from "@playwright/test";
import { sessionCookieForApp } from "./support/api";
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

// Only the Cache Storage surface used inside /embed; the test project does not load the DOM lib.
declare const caches: {
  has(name: string): Promise<boolean>;
  open(name: string): Promise<{ keys(): Promise<unknown[]> }>;
};

async function inspectLocally(page: import("@playwright/test").Page): Promise<void> {
  await dropTrace(page, TRACE);
  await expect(page.getByTestId("local-viewer-iframe")).toHaveAttribute("sandbox", VIEWER_SANDBOX);
}

test.describe("local zero-upload inspect (/embed)", () => {
  test("header sign-in opens provider choices and mode tabs support the keyboard and remember the choice", async ({
    page,
  }) => {
    await page.goto("/");
    const signIn = page.getByRole("button", { name: "Sign in", exact: true });
    await signIn.click();
    const dialog = page.getByRole("dialog", { name: "Sign in" });
    await expect(dialog.getByRole("button", { name: "Sign in with Microsoft" })).toHaveCount(0);
    for (const provider of ["GitHub", "Google"]) {
      await expect(dialog.getByRole("button", { name: `Sign in with ${provider}` })).toBeVisible();
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(signIn).toBeFocused();
    await page.getByTestId("mode-upload").focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("mode-view")).toBeFocused();
    await expect(page.getByTestId("mode-view")).toHaveAttribute("aria-selected", "true");
    await page.reload();
    await expect(page.getByTestId("mode-view")).toHaveAttribute("aria-selected", "true");
  });

  test("privacy is a dismissible popover and switching modes does not move the card", async ({
    page,
    context,
  }) => {
    await context.addCookies([sessionCookieForApp()]);
    await page.goto("/");
    const card = page.getByTestId("trace-card");
    const trigger = page.getByTestId("privacy-change");
    await expect(trigger).toBeEnabled();
    const uploadBox = await card.boundingBox();
    await trigger.click();
    const privacy = page.getByRole("dialog", { name: "Privacy", exact: true });
    await expect(privacy).toBeVisible();
    await page.getByTestId("strip-source").uncheck();
    await page.keyboard.press("Escape");
    await expect(privacy).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await page.getByRole("heading", { level: 1 }).click();
    await expect(privacy).toBeHidden();
    await expect(trigger).toBeFocused();
    await page.getByTestId("mode-view").click();
    expect(await card.boundingBox()).toEqual(uploadBox);
    await page.getByTestId("mode-upload").click();
    expect(await card.boundingBox()).toEqual(uploadBox);
    await expect(card).toContainText("source code kept");
  });

  test("browser Back returns from local inspect to the View locally drop area", async ({ page }) => {
    await inspectLocally(page);
    const frame = await perfettoFrame(page);
    await frame.waitForURL((url) => url.hash.includes("local_cache_key"));
    let backs = 0;
    await expect
      .poll(
        async () => {
          if (await page.getByTestId("dropzone-input").count()) return true;
          if (backs < 3) {
            backs++;
            // Iframe-only traversals have no top-page load event for Playwright to await.
            await page.goBack({ waitUntil: "commit", timeout: 1_000 }).catch((error: unknown) => {
              if (!(error instanceof errors.TimeoutError)) throw error;
            });
          }
          return (await page.getByTestId("dropzone-input").count()) > 0;
        },
        { timeout: 15_000, intervals: [250] },
      )
      .toBe(true);
    await expect(page.getByTestId("local-viewer-iframe")).toHaveCount(0);
    await expect(page.getByTestId("mode-view")).toHaveAttribute("aria-selected", "true");
  });

  test("the full-window viewer takes focus and hides the page behind it, and Back restores focus", async ({
    page,
  }) => {
    await inspectLocally(page);
    await expect(page.getByRole("button", { name: "Back", exact: true })).toBeFocused();
    await expect(page.locator("header")).toHaveAttribute("inert", "");
    await expect(page.locator("footer")).toHaveAttribute("inert", "");
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByTestId("dropzone-input")).toBeFocused();
    await expect(page.locator("header")).not.toHaveAttribute("inert", "");
  });

  test("toolbar Back returns home after Perfetto has loaded", async ({ page }) => {
    await inspectLocally(page);
    const frame = await perfettoFrame(page);
    await frame.waitForURL((url) => url.hash.includes("local_cache_key"));
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByTestId("dropzone-input")).toHaveCount(1);
    await expect(page.getByTestId("local-viewer-iframe")).toHaveCount(0);
  });

  test("@smoke @m4 inspect locally renders Python source with zero uploads and zero external requests", async ({
    page,
    watch,
  }) => {
    await inspectLocally(page);
    const frame = await perfettoFrame(page);
    expect(await clickPythonSlice(page, frame)).toMatch(SOURCE_PANEL);
    expect(watch.appRequests.filter((request) => request.url.includes("/api/v1/uploads"))).toEqual([]);
    expect(watch.externalUrls()).toEqual([]);
  });

  test("local inspect opens an uncompressed trace larger than Perfetto's 64 MiB message limit", async ({
    page,
  }, testInfo) => {
    // Pad between the events so the source, at the end of the file, sits beyond the 64 MiB boundary.
    const file = testInfo.outputPath("large.json");
    await writeFile(file, TRACE.toString().replace("},{", `},${" ".repeat(65 * 1024 * 1024)}{`));
    await page.goto("/");
    await page.getByTestId("mode-view").click();
    await page.getByTestId("dropzone-input").setInputFiles(file);
    const frame = await perfettoFrame(page);
    expect(await clickPythonSlice(page, frame)).toMatch(SOURCE_PANEL);
  });

  test("@m4 local inspect leaves no cached_traces entries on the viewer origin", async ({ page }) => {
    await inspectLocally(page);
    const frame = await perfettoFrame(page);
    expect(await clickPythonSlice(page, frame)).toMatch(SOURCE_PANEL);
    const embed = page.frames().find((candidate) => candidate.url().startsWith(`${VIEWER_ORIGIN}/embed`));
    if (!embed) throw new Error("the /embed frame is missing");
    const entries = await embed.evaluate(async () => {
      if (!(await caches.has("cached_traces"))) return 0;
      return (await (await caches.open("cached_traces")).keys()).length;
    });
    expect(entries).toBe(0);
  });

  test("an old anonymous trace offers the header sign-in dialog without uploading", async ({
    page,
    watch,
  }) => {
    await stubTurnstile(page);
    await page.goto("/");
    await page.getByTestId("dropzone-input").setInputFiles({
      name: "old-trace.json",
      mimeType: "application/json",
      buffer: Buffer.from('{"traceEvents":[]}'),
    });
    await expect(page.getByTestId("upgrade-prompt")).toContainText("VizTracer ≥ 2.0.0");
    await page.getByRole("button", { name: "Sign in to upload it privately as-is" }).click();
    await expect(page.getByRole("dialog", { name: "Sign in", exact: true })).toBeVisible();
    expect(watch.appRequests.filter((request) => request.url.includes("/api/v1/uploads"))).toEqual([]);
  });

  test("uploading from the local toolbar blocks navigation and preserves the one-time token", async ({
    page,
  }) => {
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
    await page.getByTestId("upload-button").click();
    try {
      await started;
      await expect(page.getByTestId("upload-progress")).toContainText("Uploading");
      await expect(page.getByTestId("mode-view")).toBeDisabled();
      await expect(page.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
      await page
        .getByRole("navigation", { name: "Main", exact: true })
        .getByRole("link", { name: "How it works" })
        .click();
      await expect(page).toHaveURL(/\/$/);
      await expect(page.getByTestId("upload-progress")).toContainText("Uploading");
    } finally {
      release();
    }
    await expect(page.getByTestId("upload-done")).toBeVisible({ timeout: 120_000 });
    await expect(page.getByTestId("delete-token")).not.toBeEmpty();
    let warning = "";
    page.once("dialog", (dialog) => {
      warning = dialog.message();
      void dialog.dismiss();
    });
    await page.getByTestId("mode-view").click();
    expect(warning).toContain("delete token");
    await expect(page.getByTestId("delete-token")).toBeVisible();
  });
});

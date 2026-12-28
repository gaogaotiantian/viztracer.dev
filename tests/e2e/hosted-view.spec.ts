// PLAN §17.1 E2E rows 1, 2c, 4 (hosted iframe) for anonymous and signed-in uploads.

import { fetchStoredTrace, sessionCookieForApp, shareViewUrl } from "./support/api";
import { e2eTrace } from "./support/fixture";
import { APP_ORIGIN } from "./support/stack";
import { expect, test } from "./support/test";
import {
  anonymousUpload,
  clickPythonSlice,
  perfettoFrame,
  SOURCE_PANEL,
  stubTurnstile,
  TURNSTILE_SCRIPT,
  VIEWER_SANDBOX,
} from "./support/ui";

const TRACE = e2eTrace();

test.describe("hosted view", () => {
  test("@smoke anonymous SPA upload strips source and anonymizes paths in the hosted view with zero external requests", async ({
    page,
    watch,
  }) => {
    await stubTurnstile(page);
    const shareUrl = await anonymousUpload(page, TRACE);
    const stored = await fetchStoredTrace(await shareViewUrl(shareUrl));
    expect(stored).toHaveProperty("metadata.viztracer_file_info.files", {});
    expect(JSON.stringify(stored)).not.toContain("alice");
    expect(JSON.stringify(stored)).toContain("<project>/");
    expect(JSON.stringify(stored)).toContain("<site-packages>/");
    expect(shareUrl).toMatch(new RegExp(`^${APP_ORIGIN}/s/[A-Za-z0-9_-]{16,64}$`));
    // Upload flows may fetch exactly one third-party script (the Turnstile widget); nothing else.
    expect(watch.externalUrls().every((url) => url === TURNSTILE_SCRIPT)).toBe(true);

    const mark = watch.mark();
    await page.goto(shareUrl);
    await expect(page.getByTestId("viewer-iframe")).toHaveAttribute("sandbox", VIEWER_SANDBOX);
    const frame = await perfettoFrame(page);
    await expect(frame.locator("body")).toContainText("trace.json.gz");
    const sidebarText = await frame.locator("body").innerText();
    expect(sidebarText.includes("v1.k1.")).toBe(false);
    // View flows: zero external requests, full stop.
    expect(watch.externalSince(mark)).toEqual([]);
  });

  test("source panel still renders after path anonymization (strip OFF, anonymize ON)", async ({
    page,
    watch,
  }) => {
    await page.context().addCookies([sessionCookieForApp()]);
    await page.goto("/");
    await page.getByTestId("privacy-change").click();
    await page.getByTestId("strip-source").uncheck();
    await expect(page.getByTestId("anonymize-paths")).toBeChecked();
    await page
      .getByTestId("dropzone-input")
      .setInputFiles({ name: "paths.json", mimeType: "application/json", buffer: TRACE });
    await expect(page).toHaveURL(/\/t\/tr_/);
    const mark = watch.mark();
    const frame = await perfettoFrame(page);
    expect(await clickPythonSlice(page, frame)).toMatch(SOURCE_PANEL);
    expect(watch.externalSince(mark)).toEqual([]);
  });
});

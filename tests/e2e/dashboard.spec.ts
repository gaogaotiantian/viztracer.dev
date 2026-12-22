// Registered-user flow with a seeded session (no OAuth): dashboard listing, hosted view, link-share warning.

import { registeredUpload, sessionCookieForApp } from "./support/api";
import { e2eTrace } from "./support/fixture";
import { expect, test } from "./support/test";
import { clickPythonSlice, perfettoFrame, SOURCE_PANEL, VIEWER_SANDBOX } from "./support/ui";

const TITLE = "E2E private trace";
const TRACE = e2eTrace();

test.describe("registered user (seeded session)", () => {
  let traceId = "";
  test.beforeAll(async () => {
    traceId = await registeredUpload(TITLE, TRACE);
  });

  test("dashboard lists the private trace, the hosted view loads, and link-sharing shows the source warning", async ({
    context,
    page,
    watch,
  }) => {
    await context.addCookies([sessionCookieForApp()]);

    await page.goto("/dashboard");
    await expect(page.getByTestId("trace-table")).toContainText(TITLE);

    await page.goto(`/t/${traceId}`);
    await expect(page.getByTestId("trace-title")).toHaveText(TITLE);
    await expect(page.getByTestId("viewer-iframe")).toHaveAttribute("sandbox", VIEWER_SANDBOX);
    const frame = await perfettoFrame(page);
    expect(await clickPythonSlice(page, frame)).toMatch(SOURCE_PANEL);

    await page.getByTestId("share-button").click();
    await page.getByTestId("visibility-unlisted").click();
    await expect(page.getByTestId("source-share-warning")).toBeVisible();
    await page.getByRole("button", { name: "Keep private" }).click();

    expect(watch.externalUrls()).toEqual([]);
  });
});

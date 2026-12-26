// Registered-user flow: automatic private upload, metadata editing, hosted view and link-share warning.
import { sessionCookieForApp } from "./support/api";
import { e2eTrace } from "./support/fixture";
import { expect, test } from "./support/test";
import { clickPythonSlice, perfettoFrame, SOURCE_PANEL, VIEWER_SANDBOX } from "./support/ui";

const TITLE = "E2E private trace";
const TRACE = e2eTrace();

test.describe("registered user (seeded session)", () => {
  test("uploads privately, edits metadata in the dashboard, and warns before sharing source", async ({
    context,
    page,
    watch,
  }) => {
    await context.addCookies([sessionCookieForApp()]);
    await page.goto("/");
    await page.getByTestId("mode-upload").click();
    await page.getByTestId("privacy-change").click();
    await page.getByTestId("strip-source").uncheck();
    await page.getByTestId("anonymize-paths").uncheck();
    await page
      .getByTestId("dropzone-input")
      .setInputFiles({ name: `${TITLE}.json`, mimeType: "application/json", buffer: TRACE });
    await expect(page).toHaveURL(/\/t\/tr_[A-Za-z0-9]+$/);
    const tracePath = new URL(page.url()).pathname;
    await expect(page.getByTestId("trace-title")).toHaveText(TITLE);
    await expect(page.getByTestId("viewer-iframe")).toHaveAttribute("sandbox", VIEWER_SANDBOX);
    const frame = await perfettoFrame(page);
    expect(await clickPythonSlice(page, frame)).toMatch(SOURCE_PANEL);

    await page.goto("/dashboard");
    await expect(page.getByTestId("trace-table")).toContainText(TITLE);
    const row = page.getByRole("row").filter({ hasText: TITLE });
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "Edit trace", exact: true });
    await editor.getByLabel("Title", { exact: true }).fill("Edited private trace");
    await editor.getByLabel("Description", { exact: true }).fill("A trace worth sharing");
    await editor.getByLabel("Tags (comma-separated)").fill("python, slow");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor).toBeHidden();
    await expect(page.getByTestId("trace-table")).toContainText("A trace worth sharing");
    await expect(page.getByTestId("trace-table")).toContainText("python");

    await page.goto(tracePath);
    await expect(page.getByTestId("trace-title")).toHaveText("Edited private trace");
    await page.getByTestId("share-button").click();
    await page.getByTestId("visibility-unlisted").click();
    await expect(page.getByTestId("source-share-warning")).toBeVisible();
    await page.getByRole("button", { name: "Keep private" }).click();
    expect(watch.externalUrls()).toEqual([]);
  });
});

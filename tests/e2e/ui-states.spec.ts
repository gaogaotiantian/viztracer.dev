import { registeredUpload, sessionCookieForApp } from "./support/api";
import { e2eTrace } from "./support/fixture";
import { direct } from "./support/stack";
import { expect, test } from "./support/test";

test("dashboard distinguishes empty storage from filtered results", async ({ context, page }) => {
  await context.addCookies([sessionCookieForApp()]);
  await page.route("**/api/v1/traces?*", (route) => route.fulfill({ json: { items: [], nextCursor: null } }));
  await page.goto("/dashboard");
  await expect(page.getByText("No traces yet.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Upload a trace" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Upload", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("trace-table")).toHaveCount(0);
  await expect(page.getByLabel("Search", { exact: true })).toHaveCount(0);
  await page.unroute("**/api/v1/traces?*");
  await registeredUpload("Dashboard state test", e2eTrace());
  await page.reload();
  await expect(page.getByTestId("trace-table")).toContainText("Dashboard state test");
  await expect(page.getByRole("link", { name: "Upload", exact: true })).toBeVisible();
  await page.getByLabel("Search", { exact: true }).fill("missing-unlikely-title");
  await expect(page.getByText("No traces match your filters.")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByTestId("trace-table")).toContainText("Dashboard state test");
});

test("pages open at the top with their own title, and Back restores the scroll position", async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 300 });
  await page.goto("/about");
  await expect(page).toHaveTitle("How it works - viztracer.dev");
  await page.evaluate(() => window.scrollTo(0, 200));
  // A Playwright click may scroll first and change the position being tested.
  await page.getByRole("link", { name: "Compare plans" }).evaluate((link: HTMLElement) => link.click());
  await expect(page).toHaveTitle("Plans and limits - viztracer.dev");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.goBack();
  await expect(page).toHaveTitle("How it works - viztracer.dev");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(200);
  await page.getByRole("link", { name: "viztracer.dev", exact: true }).click();
  await expect(page).toHaveTitle("viztracer.dev - view & share VizTracer traces");
  await page.goto("/no-such-page");
  await expect(page).toHaveTitle("Page not found - viztracer.dev");
});

test("status pages provide a site-branded home link", async ({ page }) => {
  await page.goto("/t/tr_123456789012");
  await expect(page.getByRole("heading", { name: "Sign in required" })).toBeVisible();
  await expect(page.getByRole("link", { name: "viztracer.dev", exact: true })).toHaveAttribute("href", "/");
  await page.goto("/s/abcdefghijklmnopqrstuv");
  await expect(page.getByRole("heading", { name: "Trace unavailable" })).toBeVisible();
  await expect(page.getByRole("link", { name: "viztracer.dev", exact: true })).toHaveAttribute("href", "/");
});

test("download failure offers a retry without hiding the viewer", async ({ context, page }) => {
  const id = await registeredUpload("Download test", e2eTrace());
  await context.addCookies([sessionCookieForApp()]);
  await page.goto(`/t/${id}`);
  await expect(page.getByTestId("trace-title")).toHaveText("Download test");
  await page.route(`**/api/v1/traces/${id}/ticket`, (route) => route.fulfill({ status: 500, json: {} }));
  await page.getByRole("button", { name: "Download" }).click();
  await expect(page.getByRole("alert")).toContainText("Couldn't download this trace");
  await expect(page.getByRole("button", { name: "Retry download" })).toBeVisible();
  await expect(page.getByTestId("viewer-iframe")).toBeVisible();
});

test("admin takedown dialog requires a reason and submits the owner choice", async ({ context, page }) => {
  await context.addCookies([sessionCookieForApp()]);
  await page.route("**/api/v1/me", async (route) => {
    const response = await route.fetch({ url: direct(route.request().url()) });
    const me = await response.json();
    me.user.isAdmin = true;
    await route.fulfill({ response, json: me });
  });
  await page.route("**/api/v1/admin/overview", (route) =>
    route.fulfill({
      json: {
        users: { total: 1, new24h: 0, new7d: 0, new30d: 0 },
        traces: { active: 1, pending: 0, quarantined: 0, pendingPurge: 0 },
        storage: { totalBytes: 100, anonBytes: 0, registeredBytes: 100, maxBytes: 1000 },
        guardrail: { mode: "auto", tripped: false, maxStorageGb: 1, maxDailyUploads: 10 },
        topUsers: [],
        analytics30d: null,
        lastReconcile: null,
      },
    }),
  );
  await page.route("**/api/v1/admin/reports?*", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: "report_1",
            traceId: "tr_example",
            traceState: "active",
            traceSha256: null,
            traceOwnerId: "user_1",
            reason: "spam",
            details: "",
            status: "open",
            createdAt: Date.now(),
          },
        ],
      },
    }),
  );
  let payload: unknown;
  await page.route("**/api/v1/admin/takedown/tr_example", (route) => {
    payload = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/admin");
  await expect(page.getByText("Current: Automatic")).toBeVisible();
  await page.getByRole("button", { name: "Takedown", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Take down trace" });
  await expect(dialog.getByRole("button", { name: "Take down trace" })).toBeDisabled();
  await dialog.getByLabel("Reason (required)").fill("Policy violation");
  await dialog.getByLabel("Also suspend the owner").check();
  await dialog.getByRole("button", { name: "Take down trace" }).click();
  await expect.poll(() => payload).toEqual({ reason: "Policy violation", suspendOwner: true });
});

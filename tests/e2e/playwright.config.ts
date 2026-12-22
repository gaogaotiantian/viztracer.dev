import { defineConfig } from "@playwright/test";
import { APP_ORIGIN } from "./support/stack";

// Chromium only. One shared two-origin stack (see global-setup.ts) and one worker: every test uploads into the same
// local D1/R2, and anonymous uploads are capped at 3 per IP per day, so tests must not run in parallel or retry.
export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts$/,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: [["list"], ["html", { open: "never", outputFolder: "../../playwright-report" }]],
  outputDir: "../../test-results",
  globalSetup: "./global-setup.ts",
  use: {
    baseURL: APP_ORIGIN,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    viewport: { width: 1440, height: 1000 },
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
        // app.localhost / viewer.localhost → the 127.0.0.1-bound wrangler dev servers.
        launchOptions: {
          args: ["--host-resolver-rules=MAP app.localhost 127.0.0.1, MAP viewer.localhost 127.0.0.1"],
        },
      },
    },
  ],
});

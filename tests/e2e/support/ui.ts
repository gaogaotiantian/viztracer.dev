// Browser-side helpers: SPA upload flow, Turnstile stub, and the Perfetto frame / source-panel interaction.
import { expect, type Frame, type Page } from "@playwright/test";
import { VIEWER_ORIGIN } from "./stack";

/** The only third-party script the SPA loads: the Turnstile widget inside anonymous upload modals. */
export const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const TURNSTILE_STUB =
  'window.turnstile = { render(el, o) { setTimeout(function () { o.callback("XXXX.DUMMY.TOKEN.XXXX"); }); return "w1"; }, reset() {}, remove() {} };';

export const VIEWER_SANDBOX = "allow-scripts allow-same-origin allow-downloads";

export { SOURCE_PANEL } from "./fixture";

export async function stubTurnstile(page: Page): Promise<void> {
  await page.route(/^https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js/, (route) =>
    route.fulfill({ status: 200, contentType: "application/javascript", body: TURNSTILE_STUB }),
  );
}

/** Drops a trace on the home page and waits for the local inspect summary. */
export async function dropTrace(page: Page, buffer: Buffer): Promise<void> {
  await page.goto("/");
  await page.getByTestId("dropzone-input").setInputFiles({
    name: "viztracer-e2e.json",
    mimeType: "application/json",
    buffer,
  });
  await expect(page.getByTestId("inspect-summary")).toBeVisible({ timeout: 60_000 });
}

/** Anonymous upload through the real SPA modal. Returns the share URL. `strip: false` keeps the embedded source. */
export async function anonymousUpload(
  page: Page,
  buffer: Buffer,
  opts: { strip: boolean; anonymize?: boolean },
): Promise<string> {
  await dropTrace(page, buffer);
  await page.getByTestId("upload-button").click();
  await expect(page.getByTestId("scrub-modal")).toBeVisible();
  const strip = page.getByTestId("strip-source");
  await expect(strip).toBeChecked();
  if (!opts.strip) await strip.uncheck();
  if (opts.anonymize !== undefined) {
    const anonymize = page.getByTestId("anonymize-paths");
    await expect(anonymize).toBeVisible();
    await anonymize.setChecked(opts.anonymize);
  }
  await expect(page.getByTestId("scrub-confirm")).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId("scrub-confirm").click();
  await expect(page.getByTestId("upload-done")).toBeVisible({ timeout: 120_000 });
  return page.getByTestId("share-url").inputValue();
}

/** Finds the Perfetto frame (hosted iframe, or the nested frame inside the local /embed bridge). */
export async function perfettoFrame(page: Page, timeoutMs = 120_000): Promise<Frame> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const frame = page.frames().find((f) => f.url().startsWith(`${VIEWER_ORIGIN}/perfetto/`));
    if (frame) return frame;
    if (Date.now() > deadline) throw new Error("Perfetto frame never appeared");
    await page.waitForTimeout(250);
  }
}

/**
 * Clicks down the left-middle of the timeline canvases (top to bottom, ~12 px steps) until Perfetto's Python source
 * panel renders. The e2e fixture's single thread track holds one long `main` slice, so a vertical sweep at 50–60 % of
 * the width lands on it regardless of the exact track layout. Returns the panel text.
 */
export async function clickPythonSlice(page: Page, frame: Frame): Promise<string> {
  const panel = frame.locator("pre.language-py");
  await expect(async () => {
    if ((await panel.count()) > 0) return;
    const canvases = frame.locator("canvas");
    const count = await canvases.count();
    for (let i = 0; i < count; i++) {
      const box = await canvases.nth(i).boundingBox();
      if (!box || box.width < 200 || box.height < 30) continue;
      for (const xFraction of [0.55, 0.6]) {
        for (let dy = 6; dy < Math.min(box.height, 420); dy += 12) {
          await page.mouse.click(box.x + box.width * xFraction, box.y + dy);
          await page.waitForTimeout(120);
          if ((await panel.count()) > 0) return;
        }
      }
    }
    expect(await panel.count()).toBeGreaterThan(0);
  }).toPass({ timeout: 120_000, intervals: [2_000, 4_000] });
  return (await panel.allTextContents()).join("\n");
}

// Browser-side helpers: SPA upload flow, Turnstile stub, and the Perfetto frame / source-panel interaction.
import { expect, type Frame, type Page } from "@playwright/test";
import { VIEWER_ORIGIN } from "./stack";

/** The only third-party script the SPA loads: anonymous upload / abuse-report verification. */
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

/** Chooses View locally, then drops a trace straight into the local viewer. */
export async function dropTrace(page: Page, buffer: Buffer): Promise<void> {
  await page.goto("/");
  await page.getByTestId("mode-view").click();
  await page.getByTestId("dropzone-input").setInputFiles({
    name: "viztracer-e2e.json",
    mimeType: "application/json",
    buffer,
  });
  await expect(page.getByTestId("local-viewer-iframe")).toBeVisible();
}

/** Chooses privacy options before dropping a file for automatic upload. Returns the share URL. */
export async function anonymousUpload(
  page: Page,
  buffer: Buffer,
  opts: { strip: boolean; anonymize?: boolean },
): Promise<string> {
  await page.goto("/");
  await page.getByTestId("mode-upload").click();
  await page.getByTestId("privacy-change").click();
  const strip = page.getByTestId("strip-source");
  await expect(strip).toBeChecked();
  if (!opts.strip) await strip.uncheck();
  if (opts.anonymize !== undefined) {
    const anonymize = page.getByTestId("anonymize-paths");
    await expect(anonymize).toBeVisible();
    await anonymize.setChecked(opts.anonymize);
  }
  await page
    .getByTestId("dropzone-input")
    .setInputFiles({ name: "viztracer-e2e.json", mimeType: "application/json", buffer });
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
    const frameElement = await frame.frameElement();
    const viewport = await frameElement.boundingBox();
    await frameElement.dispose();
    if (!viewport) throw new Error("Perfetto iframe is not visible");
    const canvases = frame.locator("canvas");
    const count = await canvases.count();
    for (let i = 0; i < count; i++) {
      const box = await canvases.nth(i).boundingBox();
      if (!box || box.width < 200 || box.height < 30) continue;
      // Virtualized canvases extend beyond the frame; never click the app toolbar above it.
      const top = Math.max(box.y, viewport.y);
      const bottom = Math.min(box.y + box.height, viewport.y + viewport.height, top + 420);
      const left = Math.max(box.x, viewport.x);
      const right = Math.min(box.x + box.width, viewport.x + viewport.width);
      for (const xFraction of [0.55, 0.6]) {
        for (let y = top + 6; y < bottom; y += 12) {
          await page.mouse.click(left + (right - left) * xFraction, y);
          await page.waitForTimeout(120);
          if ((await panel.count()) > 0) return;
        }
      }
    }
    expect(await panel.count()).toBeGreaterThan(0);
  }).toPass({ timeout: 120_000, intervals: [2_000, 4_000] });
  return (await panel.allTextContents()).join("\n");
}

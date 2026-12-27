// PLAN §17.1 E2E rows 1, 2c, 4 (hosted iframe) for the anonymous share flow driven through the real SPA.

import { fetchStoredTrace, shareViewUrl } from "./support/api";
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

test.describe("hosted view (/s/:token)", () => {
  test("@smoke anonymous SPA upload renders Python source in the hosted view with zero external requests", async ({
    page,
    watch,
  }) => {
    await stubTurnstile(page);
    const shareUrl = await anonymousUpload(page, TRACE, { strip: false });
    expect(shareUrl).toMatch(new RegExp(`^${APP_ORIGIN}/s/[A-Za-z0-9_-]{16,64}$`));
    // Upload flows may fetch exactly one third-party script (the Turnstile widget); nothing else.
    expect(watch.externalUrls().every((url) => url === TURNSTILE_SCRIPT)).toBe(true);

    const mark = watch.mark();
    await page.goto(shareUrl);
    await expect(page.getByTestId("viewer-iframe")).toHaveAttribute("sandbox", VIEWER_SANDBOX);
    const frame = await perfettoFrame(page);
    expect(await clickPythonSlice(page, frame)).toMatch(SOURCE_PANEL);
    const sidebarText = await frame.locator("body").innerText();
    expect(sidebarText.includes("trace.json.gz")).toBe(true);
    expect(sidebarText.includes("v1.k1.")).toBe(false);
    // View flows: zero external requests, full stop.
    expect(watch.externalSince(mark)).toEqual([]);
  });

  test("source panel still renders after path anonymization (strip OFF, anonymize ON)", async ({
    page,
    watch,
  }) => {
    await stubTurnstile(page);
    const shareUrl = await anonymousUpload(page, TRACE, { strip: false, anonymize: true });

    // The stored bytes have the sensitive prefix rewritten in the file table (print/log free text is out of scope).
    const stored = await fetchStoredTrace(await shareViewUrl(shareUrl));
    const files = Object.keys(
      (stored as { metadata: { viztracer_file_info: { files: Record<string, unknown> } } }).metadata
        .viztracer_file_info.files,
    );
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => file.startsWith("<project>/"))).toBe(true);

    const mark = watch.mark();
    await page.goto(shareUrl);
    const frame = await perfettoFrame(page);
    expect(await clickPythonSlice(page, frame)).toMatch(SOURCE_PANEL);
    expect(watch.externalSince(mark)).toEqual([]);
  });
});

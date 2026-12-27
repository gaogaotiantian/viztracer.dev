import { ApiClientError } from "@vt/contracts";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ReportModal } from "../src/components/ReportModal";
import type { TurnstileWidgetProps } from "../src/components/TurnstileWidget";
import { api } from "../src/lib/api";
import { click, type Rendered, render } from "./render";

vi.mock("../src/components/TurnstileWidget", () => ({
  TurnstileWidget: ({ onToken }: TurnstileWidgetProps) => {
    useEffect(() => onToken("test-token"), [onToken]);
    return null;
  },
}));

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.restoreAllMocks();
});

it("explains the abuse report rate limit and provides an email alternative", async () => {
  vi.spyOn(api, "reportShare").mockRejectedValue(
    new ApiClientError({ status: 429, code: "RATE_LIMITED", message: "Too many reports; try again later" }),
  );
  view = await render(<ReportModal shareToken="test-share" onClose={() => {}} />);
  await click(view.container.querySelector('button[type="submit"]'));
  expect(view.container.textContent).toContain(
    "You've sent too many reports in the last hour. Try again later, or email abuse@viztracer.dev.",
  );
  expect(view.container.textContent).not.toContain("daily upload limit");
});

it("distinguishes the per-minute report rate limit from the hourly cap", async () => {
  vi.spyOn(api, "reportShare").mockRejectedValue(
    new ApiClientError({
      status: 429,
      code: "RATE_LIMITED",
      message: "Too many requests",
      details: { scope: "share:report" },
    }),
  );
  view = await render(<ReportModal shareToken="test-share" onClose={() => {}} />);
  await click(view.container.querySelector('button[type="submit"]'));
  expect(view.container.textContent).toContain(
    "You're sending reports too quickly. Please wait a minute and try again, or email abuse@viztracer.dev.",
  );
  expect(view.container.textContent).not.toContain("last hour");
});

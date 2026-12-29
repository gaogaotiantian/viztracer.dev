import { ApiClientError } from "@vt/contracts";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { SessionProvider } from "../src/lib/session";
import { DeviceLoginPage } from "../src/pages/DeviceLogin";
import { userMe } from "./fixtures";
import { click, type Rendered, render } from "./render";

let view: Rendered | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
  vi.restoreAllMocks();
});

const page = () =>
  render(
    <SessionProvider initial={userMe}>
      <DeviceLoginPage />
    </SessionProvider>,
  );
const button = (label: string) =>
  Array.from(view?.container.querySelectorAll("button") ?? []).find((b) => b.textContent === label) ?? null;
async function enterCode(value: string) {
  const input = view?.container.querySelector('input[aria-label="Code from your terminal"]') ?? null;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    view?.container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

it("shows what is requested and for which account before anything is approved", async () => {
  const verify = vi
    .spyOn(api, "verifyDeviceCode")
    .mockResolvedValue({ status: "pending", scope: "traces:read" });
  const approve = vi
    .spyOn(api, "approveDeviceCode")
    .mockResolvedValue({ status: "approved", scope: "traces:read" });
  view = await page();
  await enterCode("abcd-efgh");
  expect(verify).toHaveBeenCalledWith({ userId: "user_1", userCode: "abcd-efgh" });
  expect(approve).not.toHaveBeenCalled();
  const review = view.byTestId("device-review");
  expect(review?.textContent).toContain(userMe.user?.email);
  expect(view.byTestId("device-access")?.textContent).toContain("cannot upload, change or delete");
  expect(review?.textContent).toContain("Only approve if you just ran vizcloud auth login yourself");

  await click(view.byTestId("device-approve"));
  expect(approve).toHaveBeenCalledWith({ userId: "user_1", userCode: "abcd-efgh" });
  expect(view.byTestId("device-approved")?.textContent).toContain(userMe.user?.email);
});

it("denies, and reports an unknown or expired code without leaving the form", async () => {
  const verify = vi
    .spyOn(api, "verifyDeviceCode")
    .mockRejectedValueOnce(new ApiClientError({ status: 404, code: "NOT_FOUND", message: "gone" }))
    .mockResolvedValue({ status: "pending", scope: "traces:write" });
  const deny = vi.spyOn(api, "denyDeviceCode").mockResolvedValue({ status: "denied", scope: "traces:write" });
  view = await page();
  await enterCode("ZZZZZZZZ");
  expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("not found or has expired");
  await enterCode("ABCDEFGH");
  expect(verify).toHaveBeenCalledTimes(2);
  expect(view.byTestId("device-access")?.textContent).toContain("delete all your traces");
  await click(button("Deny"));
  expect(deny).toHaveBeenCalled();
  expect(view.byTestId("device-denied")).not.toBeNull();
});

it("approves nothing after an account switch in another tab", async () => {
  vi.spyOn(api, "verifyDeviceCode").mockResolvedValue({ status: "pending", scope: "traces:write" });
  vi.spyOn(api, "approveDeviceCode").mockRejectedValue(
    new ApiClientError({
      status: 403,
      code: "FORBIDDEN",
      message: "You are signed in as a different account",
      details: { reason: "account_mismatch" },
    }),
  );
  const other = {
    ...userMe,
    user: userMe.user && { ...userMe.user, id: "user_2", email: "bob@example.com" },
  };
  vi.spyOn(api, "me").mockResolvedValue(other);
  view = await page();
  await enterCode("ABCDEFGH");
  await click(view.byTestId("device-approve"));
  await act(async () => {});
  expect(view.byTestId("device-approved")).toBeNull();
  expect(view.byTestId("device-review")).toBeNull();
  expect(view.container.textContent).toContain("nothing was approved");
  expect(view.container.textContent).toContain("bob@example.com");
});

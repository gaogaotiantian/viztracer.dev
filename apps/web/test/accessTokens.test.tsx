import { ApiClientError } from "@vt/contracts";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AccessTokens } from "../src/components/AccessTokens";
import { api } from "../src/lib/api";
import { click, flush, type Rendered, render } from "./render";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.restoreAllMocks();
});

const SECRET = `vt_pat_${"s".repeat(43)}`;
const token = {
  id: "tok_01JFAKE0000000000000000000",
  name: "My laptop",
  tokenHint: "ssss",
  scopes: ["traces:read" as const, "traces:write" as const],
  expiresAt: Date.now() + 86_400_000,
  lastUsedAt: null,
  createdAt: Date.now(),
};

function type(el: Element | null, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
  el?.dispatchEvent(new Event("input", { bubbles: true }));
}

it("creates a token, shows the secret once, and forgets it when the dialog closes", async () => {
  const listTokens = vi.spyOn(api, "listTokens").mockResolvedValue({ items: [] });
  const createToken = vi.spyOn(api, "createToken").mockResolvedValue({ token, secret: SECRET });
  view = await render(<AccessTokens userId="user_1" canCreate />);
  await flush();
  expect(view.container.textContent).toContain("No access tokens yet.");

  await click(view.byTestId("new-token"));
  await act(async () => type(document.querySelector('input[aria-label="Token name"]'), "  My laptop "));
  await click(view.byTestId("token-access-read"));
  await act(async () => {
    document.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
  expect(createToken).toHaveBeenCalledWith({
    userId: "user_1",
    name: "My laptop",
    scopes: ["traces:read"],
    expiresInDays: 90,
  });
  expect(
    (view.byTestId("token-secret") as HTMLInputElement | null)?.value ?? document.body.innerHTML,
  ).toContain(SECRET);

  // Escape and the close button must not discard the only copy of the secret.
  const dialog = view.byTestId("token-created");
  expect(dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.disabled).toBe(true);
  await act(async () => {
    dialog?.dispatchEvent(new Event("cancel", { cancelable: true }));
  });
  expect(document.body.innerHTML).toContain(SECRET);

  listTokens.mockResolvedValue({ items: [token] });
  await click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Done") ?? null);
  await flush();
  expect(document.body.innerHTML).not.toContain(SECRET);
  expect(view.byTestId("token-list")?.textContent).toContain("My laptop");
  expect(view.byTestId("token-list")?.textContent).toContain("vt_pat_…ssss");
  expect(view.byTestId("token-list")?.textContent).toContain("Read and write");
});

it("lists but cannot create for a suspended account, and deletes after confirmation", async () => {
  vi.spyOn(api, "listTokens").mockResolvedValue({ items: [{ ...token, expiresAt: 1 }] });
  const deleteToken = vi.spyOn(api, "deleteToken").mockResolvedValue(undefined);
  view = await render(<AccessTokens userId="user_1" canCreate={false} />);
  await flush();
  expect(view.byTestId("new-token")).toBeNull();
  expect(view.byTestId("token-list")?.textContent).toContain("Expired");

  const button = (label: string) =>
    Array.from(document.querySelectorAll("button")).find((b) => b.textContent === label) ?? null;
  await click(button("Delete"));
  expect(deleteToken).not.toHaveBeenCalled();
  await click(button("Delete token"));
  expect(deleteToken).toHaveBeenCalledWith("user_1", token.id);
});

it("says nothing was deleted when the token is already gone or belongs to another account", async () => {
  vi.spyOn(api, "listTokens").mockResolvedValue({ items: [token] });
  vi.spyOn(api, "deleteToken").mockRejectedValue(
    new ApiClientError({ status: 404, code: "NOT_FOUND", message: "Access token not found" }),
  );
  const onSessionChanged = vi.fn();
  view = await render(<AccessTokens userId="user_1" canCreate onSessionChanged={onSessionChanged} />);
  await flush();
  const button = (label: string) =>
    Array.from(document.querySelectorAll("button")).find((b) => b.textContent === label) ?? null;
  await click(button("Delete"));
  await click(button("Delete token"));
  await flush();
  expect(onSessionChanged).toHaveBeenCalled();
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
  expect(view.container.textContent).toContain("nothing was deleted");
});

it("shows and changes nothing when the session now belongs to a different account", async () => {
  const mismatch = () =>
    new ApiClientError({
      status: 403,
      code: "FORBIDDEN",
      message: "You are signed in as a different account",
      details: { reason: "account_mismatch" },
    });
  const listTokens = vi.spyOn(api, "listTokens").mockResolvedValue({ items: [token] });
  vi.spyOn(api, "createToken").mockRejectedValue(mismatch());
  vi.spyOn(api, "deleteToken").mockRejectedValue(mismatch());
  const onAccountMismatch = vi.fn();
  view = await render(<AccessTokens userId="user_1" canCreate onAccountMismatch={onAccountMismatch} />);
  await flush();
  expect(listTokens).toHaveBeenCalledWith("user_1");

  await click(view.byTestId("new-token"));
  await act(async () => type(document.querySelector('input[aria-label="Token name"]'), "laptop"));
  await act(async () => {
    document.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
  expect(view.byTestId("token-created")).toBeNull();
  expect(onAccountMismatch).toHaveBeenCalledTimes(1);
  expect(view.container.textContent).not.toContain(token.name);

  // Showing the tab again reloads the list.
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await flush();
  expect(view.container.textContent).toContain(token.name);
  await click(
    Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Delete") ?? null,
  );
  await click(
    Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Delete token") ?? null,
  );
  await flush();
  expect(onAccountMismatch).toHaveBeenCalledTimes(2);
  expect(view.container.textContent).not.toContain(token.name);

  // The list itself is refused too: the other account's tokens are never shown under this account's name.
  listTokens.mockRejectedValue(mismatch());
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await flush();
  expect(onAccountMismatch).toHaveBeenCalledTimes(3);
  expect(view.container.textContent).not.toContain(token.name);
});

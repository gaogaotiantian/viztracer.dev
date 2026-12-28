import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { anonMe } from "./fixtures";
import { click, flush } from "./render";

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

it("offers a retry instead of asking to sign in when the account request fails", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const me = vi.spyOn(api, "me").mockRejectedValue(new TypeError("Failed to fetch"));
  window.history.replaceState(null, "", "/dashboard");
  const { App } = await import("../src/App"); // The router reads the URL when the module loads.
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<App />));
    await flush();
    expect(container.querySelector("h1")?.textContent).toBe("Couldn't load your account");
    expect(container.querySelector('[data-testid^="sign-in-"]')).toBeNull();
    me.mockResolvedValue(anonMe);
    const retry = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Try again");
    await click(retry ?? null);
    await flush();
    expect(container.querySelector("h1")?.textContent).toBe("Sign in required");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

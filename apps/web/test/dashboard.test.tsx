import { ApiClientError, type ListTracesResponse, type MeResponse, type TraceItem } from "@vt/contracts";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { SessionProvider } from "../src/lib/session";
import { DashboardPage } from "../src/pages/Dashboard";
import { traceItem, userMe } from "./fixtures";
import { click, flush, type Rendered, render } from "./render";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.restoreAllMocks();
});

async function wait(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function openDashboard(items: TraceItem[], me = userMe) {
  const list = vi.spyOn(api, "listTraces").mockResolvedValue({ items, nextCursor: null });
  const rendered = await render(
    <SessionProvider initial={me}>
      <DashboardPage />
    </SessionProvider>,
  );
  view = rendered;
  await wait(300);
  return { view: rendered, list };
}

function button(text: string): HTMLButtonElement | null {
  const all = Array.from(view?.container.querySelectorAll("button") ?? []);
  return all.findLast((b) => b.textContent === text || b.getAttribute("aria-label") === text) ?? null;
}

async function type(field: Element | null | undefined, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const LATER = Date.now() + 60_000;
const notFound = () => new ApiClientError({ status: 404, code: "NOT_FOUND", message: "Trace not found" });

function rowVisibility(): string | undefined {
  return view?.container.querySelector<HTMLSelectElement>("tbody select")?.value;
}

it("shows a trace shared in another tab as shared when the user comes back", async () => {
  const { list } = await openDashboard([traceItem()]);
  expect(rowVisibility()).toBe("private");
  list.mockResolvedValue({
    items: [traceItem({ visibility: "unlisted_link", updatedAt: LATER })],
    nextCursor: null,
  });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(rowVisibility()).toBe("unlisted_link");
});

it("updates an open share dialog from the list even if its own check read older data", async () => {
  const { view, list } = await openDashboard([traceItem()]);
  vi.spyOn(api, "getTrace").mockResolvedValue({ trace: traceItem({ updatedAt: 0 }), viewCount: null });
  await click(button("Share"));
  expect(view.byTestId("visibility-private")?.getAttribute("aria-checked")).toBe("true");
  list.mockResolvedValue({
    items: [traceItem({ visibility: "unlisted_link", updatedAt: LATER })],
    nextCursor: null,
  });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  expect(view.byTestId("visibility-unlisted")?.getAttribute("aria-checked")).toBe("true");
});

it("merges a slow catch-up response without undoing a newer change made here", async () => {
  const other = "tr_01J000000000000000000001";
  const { view, list } = await openDashboard([traceItem({ hasSourceCode: false }), traceItem({ id: other })]);
  let respond: (value: ListTracesResponse) => void = () => {};
  list.mockImplementation(
    () =>
      new Promise((resolve) => {
        respond = resolve;
      }),
  );
  vi.spyOn(api, "patchTrace").mockResolvedValue({
    trace: traceItem({ visibility: "unlisted_link", updatedAt: LATER }),
  });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  const selects = () => Array.from(view.container.querySelectorAll<HTMLSelectElement>("tbody select"));
  await act(async () => {
    const select = selects()[0];
    if (select) select.value = "unlisted_link";
    select?.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () =>
    respond({
      items: [traceItem(), traceItem({ id: other, visibility: "unlisted_link", updatedAt: LATER })],
      nextCursor: null,
    }),
  );
  expect(selects().map((s) => s.value)).toEqual(["unlisted_link", "unlisted_link"]);
});

it("keeps an open edit and corrects an open share dialog when the row leaves the list", async () => {
  const { view, list } = await openDashboard([traceItem()]);
  const live = traceItem({ visibility: "unlisted_link", shareUrl: "https://app.example/s/live" });
  const getTrace = vi.spyOn(api, "getTrace").mockResolvedValue({ trace: traceItem(), viewCount: null });
  await click(button("Edit"));
  await type(view.byTestId("edit-trace-modal")?.querySelector("input"), "Draft title");
  await click(button("Share"));
  expect(view.byTestId("visibility-private")?.getAttribute("aria-checked")).toBe("true");
  list.mockResolvedValue({ items: [], nextCursor: null });
  getTrace.mockResolvedValue({ trace: { ...live, updatedAt: LATER }, viewCount: null });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  expect(view.container.querySelectorAll("tbody tr")).toHaveLength(0);
  expect(view.byTestId("edit-trace-modal")?.querySelector("input")?.value).toBe("Draft title");
  expect(view.byTestId("visibility-unlisted")?.getAttribute("aria-checked")).toBe("true");
});

it("keeps an open share dialog current when a pending row change finishes", async () => {
  const { view, list } = await openDashboard([traceItem({ hasSourceCode: false })]);
  const live = traceItem({
    visibility: "unlisted_link",
    shareUrl: "https://app.example/s/x",
    updatedAt: LATER,
  });
  let finish: () => void = () => {};
  vi.spyOn(api, "patchTrace").mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ trace: live });
    }),
  );
  vi.spyOn(api, "getTrace").mockResolvedValue({ trace: live, viewCount: null });
  await act(async () => {
    const select = view.container.querySelector<HTMLSelectElement>("tbody select");
    if (select) select.value = "unlisted_link";
    select?.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click(button("Share"));
  await act(async () => finish());
  list.mockResolvedValue({ items: [], nextCursor: null });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  expect(view.container.querySelectorAll("tbody tr")).toHaveLength(0);
  expect(view.byTestId("visibility-unlisted")?.getAttribute("aria-checked")).toBe("true");
});

it("starts over when another tab signed in to a different account", async () => {
  const { view, list } = await openDashboard([traceItem({ title: "first account trace" })]);
  await click(button("Edit"));
  list.mockResolvedValue({ items: [], nextCursor: null });
  vi.spyOn(api, "me").mockResolvedValue({ ...userMe, user: userMe.user && { ...userMe.user, id: "user_2" } });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  expect(view.container.innerHTML).not.toContain("first account trace");
});

it("saves only the edited fields and explains tags that are too long or too many", async () => {
  await openDashboard([traceItem({ title: "Old title", tags: ["keep"] })]);
  const patch = vi.spyOn(api, "patchTrace").mockResolvedValue({ trace: traceItem() });
  const field = (i: number) => view?.byTestId("edit-trace-modal")?.querySelectorAll("input")[i];
  const save = async () => {
    await act(async () => {
      view
        ?.byTestId("edit-trace-modal")
        ?.querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  };
  await click(button("Edit"));
  await type(field(1), `${"a".repeat(23)}😀`);
  await save();
  expect(view?.container.textContent).toContain(`Please shorten “${"a".repeat(23)}😀”`);
  await type(field(1), Array.from({ length: 11 }, (_, i) => `t${i}`).join(","));
  await save();
  expect(view?.container.textContent).toContain("at most 10 tags. You entered 11.");
  expect(patch).not.toHaveBeenCalled();

  await type(field(1), "keep");
  await type(field(0), "New title");
  await save();
  expect(patch.mock.calls.map(([, body]) => body)).toEqual([{ title: "New title" }]);
});

it("confirms an extension and shows the full new lifetime", async () => {
  await openDashboard([traceItem()]);
  vi.spyOn(api, "patchTrace").mockImplementation(async () => ({
    trace: traceItem({ expiresAt: Date.now() + 30 * 86_400_000 - 500 }),
  }));
  await click(button("Extend"));
  expect(view?.container.querySelector('tbody [role="status"]')?.textContent).toBe("Extended");
  expect(view?.container.textContent).toContain("in 30d 0h");
});

it.each(["Extend", "Delete"])(
  "%s drops a trace that is already gone and updates the quota",
  async (action) => {
    const { view } = await openDashboard([traceItem({ title: "gone trace" })]);
    vi.spyOn(api, "patchTrace").mockRejectedValue(notFound());
    vi.spyOn(api, "deleteTrace").mockRejectedValue(notFound());
    const me = vi.spyOn(api, "me").mockResolvedValue(userMe);
    await click(button(action));
    if (action === "Delete") await click(button("Delete"));
    await flush();
    expect(view.container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
      "“gone trace” is no longer available.",
    );
    expect(me).toHaveBeenCalled();
  },
);

it("tells a suspended user what still works", async () => {
  const user = userMe.user && { ...userMe.user, status: "suspended" as const };
  const suspended: MeResponse = { ...userMe, user };
  const { view } = await openDashboard([traceItem()], suspended);
  expect(view.container.textContent).toContain("Your account is suspended.");
});

it("ignores old search and pagination responses after filters change", async () => {
  const pending: Array<(value: ListTracesResponse) => void> = [];
  vi.spyOn(api, "listTraces").mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
  view = await render(
    <SessionProvider initial={userMe}>
      <DashboardPage />
    </SessionProvider>,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  const search = view.container.querySelector('[aria-label="Search"]') as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(search, "new");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  expect(pending).toHaveLength(2);
  await act(async () => {
    pending[1]?.({ items: [traceItem({ title: "new result" })], nextCursor: "next" });
  });
  await act(async () => {
    pending[0]?.({ items: [traceItem({ title: "old result" })], nextCursor: null });
  });
  expect(view.container.textContent).toContain("new result");
  expect(view.container.textContent).not.toContain("old result");
  expect(view.container.textContent).toContain("Load more");

  const more = Array.from(view.container.querySelectorAll("button")).find(
    (button) => button.textContent === "Load more",
  );
  await click(more ?? null);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(search, "latest");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  expect(pending).toHaveLength(4);
  await act(async () => {
    pending[3]?.({ items: [traceItem({ title: "latest result" })], nextCursor: null });
  });
  await act(async () => {
    pending[2]?.({ items: [traceItem({ title: "stale page" })], nextCursor: "old-next" });
  });
  expect(view.container.textContent).toContain("latest result");
  expect(view.container.textContent).not.toContain("stale page");
  expect(view.container.textContent).not.toContain("Load more");
});

it("edits title, description and comma-separated tags together", async () => {
  const trace = traceItem();
  vi.spyOn(api, "listTraces").mockResolvedValue({ items: [trace], nextCursor: null });
  const patch = vi.spyOn(api, "patchTrace").mockResolvedValue({
    trace: traceItem({
      title: "Updated title",
      description: "A useful description",
      tags: ["python", "slow"],
    }),
  });
  view = await render(
    <SessionProvider initial={userMe}>
      <DashboardPage />
    </SessionProvider>,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  const edit = Array.from(view.container.querySelectorAll("button")).find(
    (button) => button.textContent === "Edit",
  );
  await click(edit ?? null);
  const dialog = view.byTestId("edit-trace-modal");
  const values = ["Updated title", "A useful description", "python, slow, python"];
  const fields = dialog?.querySelectorAll("input, textarea") ?? [];
  await act(async () => {
    fields.forEach((field, index) => {
      const prototype =
        field.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      setter?.call(field, values[index]);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  });
  await act(async () => {
    dialog?.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(patch).toHaveBeenCalledWith(trace.id, {
    title: "Updated title",
    description: "A useful description",
    tags: ["python", "slow"],
  });
  expect(view.byTestId("edit-trace-modal")).toBeNull();
  expect(view.container.textContent).toContain("A useful description");
});

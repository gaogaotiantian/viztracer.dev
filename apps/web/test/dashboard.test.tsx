import type { ListTracesResponse } from "@vt/contracts";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { SessionProvider } from "../src/lib/session";
import { DashboardPage } from "../src/pages/Dashboard";
import { traceItem, userMe } from "./fixtures";
import { click, type Rendered, render } from "./render";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.restoreAllMocks();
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

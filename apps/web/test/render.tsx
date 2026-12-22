import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, MemoryRouter, type RouteObject, RouterProvider } from "react-router";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom does not implement the native dialog methods; browser focus/inert behavior is covered by E2E.
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
}

export interface Rendered {
  container: HTMLElement;
  byTestId(id: string): HTMLElement | null;
  unmount(): void;
}

export async function render(node: ReactNode): Promise<Rendered> {
  return renderTree(<MemoryRouter>{node}</MemoryRouter>);
}

export async function renderDataRouter(routes: RouteObject[]) {
  const router = createMemoryRouter(routes);
  const view = await renderTree(<RouterProvider router={router} />);
  return { ...view, router };
}

async function renderTree(node: ReactNode): Promise<Rendered> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root | undefined;
  await act(async () => {
    root = createRoot(container);
    root.render(node);
  });
  return {
    container,
    byTestId: (id) => document.querySelector(`[data-testid="${id}"]`),
    unmount: () => {
      act(() => root?.unmount());
      container.remove();
    },
  };
}

export async function click(el: Element | null): Promise<void> {
  if (!el) throw new Error("element not found");
  await act(async () => {
    (el as HTMLElement).click();
  });
}

/** Lets pending promises/effects settle. */
export async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

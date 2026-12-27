import type { MeResponse } from "@vt/contracts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { CARD, FOCUS_RING } from "./ui";

type User = NonNullable<MeResponse["user"]>;

const itemCls = `block rounded-md px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-100 ${FOCUS_RING}`;

/** Phone-sized account control: an avatar button that opens the nav links and Sign out. */
export function AccountMenu({ user, onSignOut }: { user: User; onSignOut(): void }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const { key } = useLocation();
  const label = user.name || user.email;
  const close = useCallback(() => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  }, []);

  // Following a link (or signing out) navigates; close the menu then.
  // biome-ignore lint/correctness/useExhaustiveDependencies: closes on every navigation
  useEffect(() => setOpen(false), [key]);
  useEffect(() => {
    if (!open) return;
    function outside(event: MouseEvent) {
      if (
        event.target instanceof Node &&
        !panel.current?.contains(event.target) &&
        !button.current?.contains(event.target)
      )
        close();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
    }
    document.addEventListener("click", outside);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", outside);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  return (
    <div className="relative md:hidden">
      <button
        ref={button}
        type="button"
        aria-label="Account menu"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => (open ? close() : setOpen(true))}
        className={`flex h-9 w-9 items-center justify-center rounded-full bg-teal-700 text-sm font-semibold text-white uppercase hover:bg-teal-800 ${FOCUS_RING}`}
      >
        {Array.from(label)[0]}
      </button>
      {open && (
        <div
          ref={panel}
          id={id}
          className={`absolute top-full right-0 z-30 mt-2 w-64 max-w-[calc(100vw-2rem)] p-2 shadow-lg ${CARD}`}
        >
          <div className="mb-1 border-b border-slate-100 px-3 pt-1 pb-2 text-sm [overflow-wrap:anywhere]">
            <div className="font-medium text-slate-900">{user.name || user.email}</div>
            {user.name && <div className="text-slate-500">{user.email}</div>}
          </div>
          <nav aria-label="Account" className="flex flex-col">
            <Link to="/dashboard" className={itemCls}>
              Dashboard
            </Link>
            <Link to="/about" className={itemCls}>
              How it works
            </Link>
            <Link to="/plans" className={itemCls}>
              Plans
            </Link>
            <Link to="/settings" className={itemCls}>
              Settings
            </Link>
            {user.isAdmin && (
              <Link to="/admin" className={itemCls}>
                Admin
              </Link>
            )}
            <button type="button" className={itemCls} onClick={onSignOut}>
              Sign out
            </button>
          </nav>
        </div>
      )}
    </div>
  );
}

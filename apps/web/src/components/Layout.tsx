import { useState } from "react";
import { Link, NavLink, Outlet, useNavigate } from "react-router";
import { signOut } from "../lib/auth";
import { useSession } from "../lib/session";
import { SignInButtons } from "./SignInButtons";
import { Button, Modal } from "./ui";

const navCls = ({ isActive }: { isActive: boolean }) =>
  `rounded px-2 py-1 text-sm ${isActive ? "bg-slate-200 font-medium" : "text-slate-700 hover:bg-slate-100"}`;

export function Layout() {
  const { me, refresh } = useSession();
  const navigate = useNavigate();
  const [signInOpen, setSignInOpen] = useState(false);
  const user = me?.user ?? null;
  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-2">
          <Link to="/" className="mr-2 flex items-center gap-2 font-semibold">
            <img src="/favicon.svg" alt="" className="h-6 w-6" />
            viztracer.dev
          </Link>
          <nav className="flex flex-1 items-center gap-1">
            {user && (
              <NavLink to="/dashboard" className={navCls}>
                Dashboard
              </NavLink>
            )}
            {user?.isAdmin && (
              <NavLink to="/admin" className={navCls}>
                Admin
              </NavLink>
            )}
          </nav>
          {user ? (
            <div className="flex items-center gap-2 text-sm">
              <NavLink to="/settings" className={navCls}>
                {user.name || user.email}
              </NavLink>
              <Button
                variant="ghost"
                onClick={async () => {
                  await signOut();
                  await refresh();
                  navigate("/");
                }}
              >
                Sign out
              </Button>
            </div>
          ) : (
            <button
              type="button"
              aria-haspopup="dialog"
              className="text-sm text-teal-800 hover:underline"
              onClick={() => setSignInOpen(true)}
            >
              Sign in
            </button>
          )}
        </div>
      </header>
      {signInOpen && !user && (
        <Modal title="Sign in" onClose={() => setSignInOpen(false)}>
          <SignInButtons />
        </Modal>
      )}
      <main className="flex-1">
        <Outlet />
      </main>
      <footer className="border-t border-slate-200 bg-white text-xs text-slate-500">
        <div className="mx-auto flex max-w-6xl flex-wrap gap-4 px-4 py-3">
          <span>viztracer.dev (beta)</span>
          <Link to="/legal/terms">Terms</Link>
          <Link to="/legal/privacy">Privacy</Link>
          <Link to="/legal/aup">Acceptable Use</Link>
          <Link to="/legal/dmca">Copyright &amp; Abuse</Link>
        </div>
      </footer>
    </div>
  );
}

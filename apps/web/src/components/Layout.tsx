import { useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { REPO_URL } from "../config";
import { signOut } from "../lib/auth";
import { useSession } from "../lib/session";
import { AccountMenu } from "./AccountMenu";
import { DashboardIcon, GitHubIcon } from "./icons";
import { SignInButtons } from "./SignInButtons";
import { SiteBrand } from "./SiteBrand";
import { Button, FOCUS_RING, Modal, textLink } from "./ui";

export interface LayoutContext {
  openSignIn(): void;
  /** True while a page shows a full-window view that covers the header and footer. */
  setImmersive(immersive: boolean): void;
}

const navCls = ({ isActive }: { isActive: boolean }) =>
  `rounded-md px-2 py-1.5 text-sm transition-colors lg:px-2.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 ${isActive ? "bg-teal-50 font-medium text-teal-800" : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"}`;

export function Layout() {
  const { me, refresh } = useSession();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [signInOpen, setSignInOpen] = useState(false);
  const [immersive, setImmersive] = useState(false);
  const user = me?.user ?? null;
  const logOut = async () => {
    await signOut();
    await refresh();
    navigate("/");
  };
  return (
    <div className="flex min-h-svh flex-col">
      <header
        inert={immersive}
        aria-hidden={immersive || undefined}
        className="sticky top-0 z-20 shrink-0 border-b border-slate-200/80 bg-white/80 backdrop-blur"
      >
        {import.meta.env.STAGING && (
          <div className="bg-amber-100 px-4 py-2 text-center text-sm text-amber-950">
            <strong>Staging</strong> · Accounts and traces may be deleted at any time without notice. Keep
            your own copies.
          </div>
        )}
        <div className="mx-auto flex min-h-14 max-w-7xl items-center gap-x-2 px-4 lg:gap-x-3 lg:px-6">
          <SiteBrand />
          <span className="hidden min-[360px]:inline rounded-full bg-teal-50 px-2 py-0.5 text-xs font-semibold tracking-wide text-teal-800 ring-1 ring-inset ring-teal-700/15">
            Beta
          </span>
          <nav aria-label="Main" className="ml-2 hidden items-center gap-1 md:flex lg:ml-3">
            {user && (
              <NavLink
                to="/dashboard"
                className={(state) => `${navCls(state)} inline-flex items-center gap-1.5 font-medium`}
              >
                <DashboardIcon className="size-4 text-teal-700" />
                Dashboard
              </NavLink>
            )}
            <NavLink to="/about" className={navCls}>
              How it works
            </NavLink>
            <NavLink to="/plans" className={navCls}>
              Plans
            </NavLink>
            {user?.isAdmin && (
              <NavLink to="/admin" className={navCls}>
                Admin
              </NavLink>
            )}
          </nav>
          <div className="ml-auto flex min-w-0 items-center gap-2 sm:gap-3">
            <a
              href={REPO_URL}
              aria-label="viztracer.dev on GitHub"
              target="_blank"
              rel="noreferrer noopener"
              className={`rounded-md p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 ${FOCUS_RING}`}
            >
              <GitHubIcon className="h-5 w-5" />
            </a>
            {user ? (
              <>
                <AccountMenu user={user} onSignOut={() => void logOut()} />
                <div className="hidden min-w-0 items-center gap-1 text-sm md:flex">
                  <NavLink
                    to="/settings"
                    className={(state) => `${navCls(state)} min-w-0`}
                    title={user.email}
                  >
                    <span className="block max-w-48 truncate lg:max-w-56">{user.name || user.email}</span>
                  </NavLink>
                  <Button variant="ghost" onClick={() => void logOut()}>
                    Sign out
                  </Button>
                </div>
              </>
            ) : (
              <Button aria-haspopup="dialog" onClick={() => setSignInOpen(true)}>
                Sign in
              </Button>
            )}
          </div>
        </div>
      </header>
      {signInOpen && !user && (
        <Modal title="Sign in" size="narrow" onClose={() => setSignInOpen(false)}>
          <p className="mb-6 text-sm leading-relaxed text-slate-600">
            Sign in to keep traces private and manage them from your dashboard.
          </p>
          {/* Signing in from the CLI login page must come back to it, not go to the dashboard. */}
          <SignInButtons {...(pathname === "/device" ? { callbackURL: "/device" } : {})} />
          <p className="mt-6 text-center text-xs leading-relaxed text-slate-500">
            By continuing you agree to the{" "}
            <Link to="/legal/terms" className={`underline ${textLink}`} onClick={() => setSignInOpen(false)}>
              Terms
            </Link>{" "}
            and{" "}
            <Link
              to="/legal/privacy"
              className={`underline ${textLink}`}
              onClick={() => setSignInOpen(false)}
            >
              Privacy Policy
            </Link>
            .
          </p>
        </Modal>
      )}
      <main className="flex flex-1 flex-col">
        <Outlet context={{ openSignIn: () => setSignInOpen(true), setImmersive } satisfies LayoutContext} />
      </main>
      <footer
        inert={immersive}
        aria-hidden={immersive || undefined}
        className="shrink-0 border-t border-slate-200/80 bg-white text-sm text-slate-500"
      >
        <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-5 sm:flex-row sm:items-center sm:justify-between lg:px-6">
          <span className="shrink-0">© viztracer.dev · Beta</span>
          <nav
            aria-label="Footer"
            className="flex flex-wrap gap-x-5 gap-y-2 [&_a:hover]:text-slate-900 [&_a]:transition-colors"
          >
            <Link to="/about">How it works</Link>
            <Link to="/plans">Plans</Link>
            <Link to="/legal/terms">Terms</Link>
            <Link to="/legal/privacy">Privacy</Link>
            <Link to="/legal/aup">Acceptable Use</Link>
            <Link to="/legal/dmca">Copyright &amp; Abuse</Link>
            <a href={REPO_URL} target="_blank" rel="noreferrer noopener">
              GitHub
            </a>
          </nav>
        </div>
      </footer>
    </div>
  );
}

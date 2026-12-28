import type { ReactNode } from "react";
import {
  createBrowserRouter,
  Navigate,
  Outlet,
  type RouteObject,
  RouterProvider,
  ScrollRestoration,
  useLocation,
} from "react-router";
import { Layout } from "./components/Layout";
import { SignInButtons } from "./components/SignInButtons";
import { SiteBrand } from "./components/SiteBrand";
import { Button, CARD, PageTitle } from "./components/ui";
import { errorMessage } from "./lib/api";
import { SessionProvider, useSession } from "./lib/session";
import { AboutPage } from "./pages/About";
import { AdminPage } from "./pages/Admin";
import { DashboardPage } from "./pages/Dashboard";
import { DeviceLoginPage } from "./pages/DeviceLogin";
import { HomePage } from "./pages/Home";
import { LegalPage } from "./pages/Legal";
import { NotFoundPage } from "./pages/NotFound";
import { PlansPage } from "./pages/Plans";
import { SettingsPage } from "./pages/Settings";
import { ShareViewPage } from "./pages/ShareView";
import { TraceViewPage } from "./pages/TraceView";

function RequireUser({ children, admin = false }: { children: ReactNode; admin?: boolean }) {
  const { me, loading, error, refresh } = useSession();
  const { pathname } = useLocation();
  const traceGate = pathname.startsWith("/t/");
  const deviceGate = pathname === "/device";
  if (loading) return <div className="p-6 text-sm text-slate-500">Loading…</div>;
  if (!me) {
    // The account request failed, so we don't know whether anyone is signed in.
    return (
      <div className="flex flex-1 items-center justify-center px-4 py-16">
        <section className={`w-full max-w-md space-y-6 p-6 sm:p-8 ${CARD}`}>
          <div className="space-y-2">
            <PageTitle className="">Couldn't load your account</PageTitle>
            <p className="text-sm leading-relaxed text-slate-600">{errorMessage(error)}</p>
          </div>
          <Button onClick={() => void refresh()}>Try again</Button>
        </section>
      </div>
    );
  }
  if (!me.user) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 py-16">
        <section className={`w-full max-w-md space-y-6 p-6 sm:p-8 ${CARD}`}>
          <div className="space-y-2">
            {traceGate && <SiteBrand className="mb-3" />}
            <PageTitle className="">Sign in required</PageTitle>
            <p className="text-sm leading-relaxed text-slate-600">
              {traceGate
                ? "Sign in to view this private trace."
                : deviceGate
                  ? "Sign in to connect the VizTracer CLI to your account. You'll enter the code from your terminal next."
                  : "Sign in to keep traces private and manage them from your dashboard."}
            </p>
          </div>
          <SignInButtons callbackURL={window.location.pathname} />
        </section>
      </div>
    );
  }
  if (admin && !me.user.isAdmin) return <Navigate to="/" replace />;
  return <>{children}</>;
}

const routes: RouteObject[] = [
  {
    element: <Layout />,
    children: [
      { path: "/", element: <HomePage /> },
      { path: "/plans", element: <PlansPage /> },
      { path: "/about", element: <AboutPage /> },
      {
        path: "/dashboard",
        element: (
          <RequireUser>
            <DashboardPage />
          </RequireUser>
        ),
      },
      {
        path: "/settings",
        element: (
          <RequireUser>
            <SettingsPage />
          </RequireUser>
        ),
      },
      {
        path: "/device",
        element: (
          <RequireUser>
            <DeviceLoginPage />
          </RequireUser>
        ),
      },
      {
        path: "/admin",
        element: (
          <RequireUser admin>
            <AdminPage />
          </RequireUser>
        ),
      },
      { path: "/legal/:page", element: <LegalPage /> },
      { path: "*", element: <NotFoundPage /> },
    ],
  },
  {
    element: (
      <main className="flex min-h-dvh flex-col">
        <Outlet />
      </main>
    ),
    children: [
      {
        path: "/t/:id",
        element: (
          <RequireUser>
            <TraceViewPage />
          </RequireUser>
        ),
      },
      { path: "/s/:token", element: <ShareViewPage /> },
    ],
  },
];

function Root() {
  return (
    <>
      <ScrollRestoration />
      <Outlet />
    </>
  );
}

const router = createBrowserRouter([{ element: <Root />, children: routes }]);

export function App() {
  return (
    <SessionProvider>
      <RouterProvider router={router} />
    </SessionProvider>
  );
}

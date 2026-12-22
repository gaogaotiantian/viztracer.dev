import type { ReactNode } from "react";
import { createBrowserRouter, Navigate, RouterProvider } from "react-router";
import { Layout } from "./components/Layout";
import { SignInButtons } from "./components/SignInButtons";
import { SessionProvider, useSession } from "./lib/session";
import { AdminPage } from "./pages/Admin";
import { DashboardPage } from "./pages/Dashboard";
import { HomePage } from "./pages/Home";
import { LegalPage } from "./pages/Legal";
import { NotFoundPage } from "./pages/NotFound";
import { SettingsPage } from "./pages/Settings";
import { ShareViewPage } from "./pages/ShareView";
import { TraceViewPage } from "./pages/TraceView";

function RequireUser({ children, admin = false }: { children: ReactNode; admin?: boolean }) {
  const { me, loading } = useSession();
  if (loading) return <div className="p-6 text-sm text-slate-500">Loading…</div>;
  if (!me?.user) {
    return (
      <div className="mx-auto max-w-md space-y-3 px-4 py-12">
        <h1 className="text-xl font-semibold">Sign in required</h1>
        <SignInButtons callbackURL={window.location.pathname} />
      </div>
    );
  }
  if (admin && !me.user.isAdmin) return <Navigate to="/" replace />;
  return <>{children}</>;
}

const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { path: "/", element: <HomePage /> },
      {
        path: "/t/:id",
        element: (
          <RequireUser>
            <TraceViewPage />
          </RequireUser>
        ),
      },
      { path: "/s/:token", element: <ShareViewPage /> },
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
]);

export function App() {
  return (
    <SessionProvider>
      <RouterProvider router={router} />
    </SessionProvider>
  );
}

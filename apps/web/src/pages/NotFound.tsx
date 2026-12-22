import { Link } from "react-router";

export function NotFoundPage() {
  return (
    <div className="mx-auto max-w-3xl px-4 py-16 text-center">
      <h1 className="text-2xl font-semibold">Page not found</h1>
      <p className="mt-2 text-slate-600">
        The link may be wrong, or the trace may have expired or been removed.{" "}
        <Link to="/" className="text-teal-800 underline">
          Go home
        </Link>
      </p>
    </div>
  );
}

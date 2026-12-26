import { Link } from "react-router";

export function SiteBrand({ className = "" }: { className?: string }) {
  return (
    <Link
      to="/"
      className={`inline-flex shrink-0 items-center gap-2 font-semibold tracking-tight ${className}`}
    >
      <img src="/favicon.svg" alt="" className="h-7 w-7" />
      viztracer.dev
    </Link>
  );
}

import type { ReactNode } from "react";
import { Link } from "react-router";

/**
 * Shared toolbar for the three full-window viewers (owner, public share, local).
 * Identity (logo, title, meta) on the left; same-height actions on the right.
 * One row from md up; on phones the actions drop to a second row.
 */
export function ViewerToolbar({
  title,
  titleTestId,
  meta,
  children,
}: {
  title: string;
  titleTestId?: string;
  meta: string;
  children: ReactNode;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-slate-200 bg-white px-3 py-2 text-sm sm:px-4 md:flex-nowrap">
      <div className="flex min-w-0 basis-full items-center gap-3 md:basis-auto md:flex-1">
        <Link
          to="/"
          aria-label="viztracer.dev"
          className="flex shrink-0 items-center gap-2 rounded-md font-semibold tracking-tight text-slate-900"
        >
          <img src="/favicon.svg" alt="" className="h-6 w-6" />
          <span className="max-lg:hidden">viztracer.dev</span>
        </Link>
        <div className="min-w-0 flex-1 leading-tight">
          <strong
            className="block [overflow-wrap:anywhere] sm:truncate"
            title={title}
            data-testid={titleTestId}
          >
            {title}
          </strong>
          <span className="block truncate text-xs text-slate-500">{meta}</span>
        </div>
      </div>
      <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-2 md:w-auto">
        {children}
      </div>
    </div>
  );
}

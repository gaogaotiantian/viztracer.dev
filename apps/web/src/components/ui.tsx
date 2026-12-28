import {
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ComponentProps,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";
import { usePageTitle } from "../lib/usePageTitle";
import { XIcon } from "./icons";

export const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600";

export const FIELD = `rounded-md border border-slate-300 bg-white px-3 py-2 text-sm ${FOCUS_RING}`;
export const FIELD_SM = `h-8 rounded-md border border-slate-300 bg-white px-2 text-sm ${FOCUS_RING}`;

type Variant = "primary" | "secondary" | "danger" | "danger-outline" | "ghost";
type Size = "md" | "sm";
const VARIANTS: Record<Variant, string> = {
  primary: "bg-teal-700 text-white hover:bg-teal-800 disabled:bg-teal-700/50",
  secondary: "bg-white text-slate-800 ring-1 ring-slate-300 hover:bg-slate-100 disabled:opacity-50",
  danger: "bg-red-600 text-white hover:bg-red-700 disabled:bg-red-600/50",
  "danger-outline": "bg-white text-red-700 ring-1 ring-red-200 hover:bg-red-50 disabled:opacity-50",
  ghost: "text-slate-700 hover:bg-slate-100 disabled:opacity-50",
};
// md is the default; sm is the one toolbar/row control size.
const SIZES: Record<Size, string> = {
  md: "px-3.5 py-2",
  sm: "h-8 px-2.5",
};

function buttonClass(variant: Variant, size: Size, className: string): string {
  return `inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors ${FOCUS_RING} disabled:cursor-not-allowed ${SIZES[size]} ${VARIANTS[variant]} ${className}`;
}

export function Button({
  variant = "primary",
  size = "md",
  className = "",
  ...rest
}: ComponentProps<"button"> & { variant?: Variant; size?: Size }) {
  return <button type="button" className={buttonClass(variant, size, className)} {...rest} />;
}

/** A router link (`to`) or plain anchor (`href`) that looks like a Button. */
export function LinkButton({
  to,
  href,
  variant = "primary",
  size = "md",
  className = "",
  ...rest
}: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
  to?: string;
  href?: string;
  variant?: Variant;
  size?: Size;
}) {
  const cls = buttonClass(variant, size, className);
  if (to !== undefined) return <Link to={to} className={cls} {...rest} />;
  return <a href={href} className={cls} {...rest} />;
}

/** Square icon-only button. The accessible name is required and doubles as the tooltip. */
export function IconButton({
  label,
  size = "sm",
  className = "",
  children,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & {
  label: string;
  size?: "sm" | "md";
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={`inline-flex shrink-0 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent ${size === "md" ? "h-10 w-10" : "h-8 w-8"} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

// Where a label collapses to an icon. "md"/"lg": icon-only below that breakpoint.
// "mid": icon-only only between sm and lg (below sm the control sits in a roomy stacked row).
const COLLAPSE = {
  md: { button: "max-md:w-8 max-md:px-0", label: "max-md:hidden", icon: "md:hidden" },
  lg: { button: "max-lg:w-8 max-lg:px-0", label: "max-lg:hidden", icon: "lg:hidden" },
  mid: { button: "sm:max-lg:w-8 sm:max-lg:px-0", label: "sm:max-lg:hidden", icon: "hidden sm:max-lg:inline" },
} as const;

/** Small button that shows only its icon (with a tooltip) until the label fits. */
export function ActionButton({
  label,
  icon,
  collapse,
  variant = "secondary",
  className = "",
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & {
  label: string;
  icon: ReactNode;
  collapse: keyof typeof COLLAPSE;
  variant?: Variant;
}) {
  const c = COLLAPSE[collapse];
  return (
    <Button
      variant={variant}
      size="sm"
      aria-label={label}
      title={label}
      className={`${c.button} ${className}`}
      {...rest}
    >
      <span aria-hidden="true" className={`flex ${c.icon}`}>
        {icon}
      </span>
      <span className={c.label}>{label}</span>
    </Button>
  );
}

export const textLink =
  "text-teal-800 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600";

export const CARD = "rounded-xl bg-white shadow-sm ring-1 ring-slate-200";
export const CARD_PAD = "p-4 sm:p-5";

export function Card({ className = "", ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={`${CARD} ${CARD_PAD} ${className}`} {...rest} />;
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  testId?: string;
}

/**
 * Two-or-more way switch. `role="tab"` pairs with a tabpanel (`idPrefix` wires up ids);
 * `role="radio"` is a plain choice. Arrow keys, Home and End move the selection.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  role,
  idPrefix,
  disabled = false,
  className = "",
}: {
  options: SegmentedOption<T>[];
  value: T;
  onChange(value: T): void;
  label: string;
  role: "tab" | "radio";
  idPrefix?: string;
  disabled?: boolean;
  className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const current = options.findIndex((o) => o.value === value);
    let next: number;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (current + 1) % options.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp")
      next = (current - 1 + options.length) % options.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = options.length - 1;
    else return;
    event.preventDefault();
    const option = options[next];
    if (!option) return;
    onChange(option.value);
    refs.current[next]?.focus();
  }
  return (
    <div
      {...{ role: role === "tab" ? "tablist" : "radiogroup", "aria-label": label }}
      className={`flex gap-1 rounded-xl bg-slate-100 p-1 ${className}`}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            ref={(el) => {
              refs.current[index] = el;
            }}
            type="button"
            role={role}
            id={idPrefix ? `${idPrefix}-${option.value}` : undefined}
            aria-controls={role === "tab" && idPrefix ? `${idPrefix}-panel-${option.value}` : undefined}
            {...(role === "tab" ? { "aria-selected": selected } : { "aria-checked": selected })}
            tabIndex={selected ? 0 : -1}
            disabled={disabled}
            data-testid={option.testId}
            onClick={() => onChange(option.value)}
            onKeyDown={onKeyDown}
            className={`flex-1 rounded-lg px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors ${FOCUS_RING} disabled:opacity-50 ${selected ? "bg-white text-teal-800 shadow-sm" : "text-slate-600 hover:text-slate-900"}`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function Modal({
  title,
  onClose,
  children,
  testId,
  closeDisabled = false,
  size = "default",
}: {
  title: string;
  onClose(): void;
  closeDisabled?: boolean;
  children: ReactNode;
  testId?: string;
  size?: "default" | "narrow";
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  // Close before React removes the dialog so the browser can restore focus to its opener.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid={testId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!closeDisabled) onClose();
      }}
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none overflow-y-auto border-0 bg-transparent p-4 pt-16 backdrop:bg-slate-900/50"
    >
      <div
        className={`mx-auto w-full rounded-xl bg-white p-6 shadow-xl ${size === "narrow" ? "max-w-md" : "max-w-xl"}`}
      >
        <div className="mb-4 flex items-start justify-between gap-4">
          <SectionTitle id={titleId}>{title}</SectionTitle>
          <IconButton
            label="Close"
            size="md"
            disabled={closeDisabled}
            className="-mt-2 -mr-2"
            onClick={onClose}
          >
            <XIcon className="h-5 w-5" />
          </IconButton>
        </div>
        {children}
      </div>
    </dialog>
  );
}

export function CopyField({
  label,
  value,
  testId,
  primary = false,
  onCopied,
}: {
  label: string;
  value: string;
  testId?: string;
  primary?: boolean;
  onCopied?(): void;
}) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const ref = useRef<HTMLInputElement>(null);
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-xs font-medium text-slate-600">
        {label}
      </label>
      <div className="flex gap-2">
        <input
          id={id}
          ref={ref}
          readOnly
          value={value}
          data-testid={testId}
          className={`min-w-0 flex-1 ${FIELD_SM} bg-slate-50 font-mono text-xs`}
          onFocus={(e) => e.currentTarget.select()}
          onCopy={({ currentTarget: el }) => {
            if (el.selectionStart === 0 && el.selectionEnd === value.length) onCopied?.();
          }}
        />
        <Button
          variant={primary ? "primary" : "secondary"}
          size="sm"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setCopyStatus("copied");
              onCopied?.();
              setTimeout(() => setCopyStatus("idle"), 1500);
            } catch {
              setCopyStatus("failed");
              ref.current?.focus();
              ref.current?.select();
            }
          }}
        >
          {copyStatus === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      {copyStatus === "failed" && (
        <p role="status" className="text-xs text-slate-600">
          Press Ctrl+C / ⌘C to copy.
        </p>
      )}
    </div>
  );
}

export function ErrorText({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p role="alert" className="break-words rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
      {children}
    </p>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn"; children: ReactNode }) {
  const cls =
    tone === "warn" ? "bg-amber-50 text-amber-900 ring-amber-200" : "bg-teal-50 text-teal-900 ring-teal-200";
  return <div className={`rounded-md px-3 py-2 text-sm ring-1 ${cls}`}>{children}</div>;
}

export function Badge({
  tone,
  title,
  children,
}: {
  tone: "ok" | "warn" | "bad" | "neutral";
  title?: string;
  children: ReactNode;
}) {
  const cls = {
    ok: "bg-emerald-100 text-emerald-700",
    warn: "bg-amber-100 text-amber-800",
    bad: "bg-red-100 text-red-700",
    neutral: "bg-slate-100 text-slate-700",
  }[tone];
  return (
    <span
      title={title}
      className={`inline-block max-w-full truncate rounded px-2 py-0.5 text-xs font-medium ${cls}`}
    >
      {children}
    </span>
  );
}

/** The page heading, which also names the browser tab. */
export function PageTitle({ children, className = "mb-4" }: { children: string; className?: string }) {
  usePageTitle(children);
  return <h1 className={`text-2xl font-semibold tracking-tight ${className}`}>{children}</h1>;
}

export function SectionTitle({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h2 id={id} className="text-lg font-semibold text-slate-900">
      {children}
    </h2>
  );
}

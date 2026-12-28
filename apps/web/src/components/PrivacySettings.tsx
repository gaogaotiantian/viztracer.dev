import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { PrivacyOptions } from "../lib/prepare";
import { ChevronDownIcon, ShieldIcon } from "./icons";
import { SectionTitle, Segmented } from "./ui";

export const TRACE_CARD_FOOTER_ROW =
  "flex min-h-20 items-center gap-3 px-4 py-3 text-sm text-slate-500 sm:min-h-16 sm:px-6";

export function PrivacySettings({
  options,
  onChange,
  anonymous,
  disabled,
}: {
  options: PrivacyOptions;
  onChange(options: PrivacyOptions): void;
  anonymous: boolean;
  disabled: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const { mode } = options;
  const summary =
    mode === "unmodified"
      ? "Unmodified · private"
      : `${options.stripSourceCode || options.anonymize ? "Scrubbed" : "Not scrubbed"} · source code ${options.stripSourceCode ? "stripped" : "kept"} · paths ${options.anonymize ? "anonymized" : "kept"}`;
  const close = useCallback(() => {
    setExpanded(false);
    button.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!expanded) return;
    panel.current?.focus({ preventScroll: true });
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
      event.stopPropagation();
      close();
    }
    document.addEventListener("click", outside);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", outside);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [expanded, close]);
  useEffect(() => {
    if ((anonymous || disabled) && expanded) close();
  }, [anonymous, disabled, expanded, close]);

  return (
    <div className="relative border-t border-slate-100">
      <div className={TRACE_CARD_FOOTER_ROW}>
        <span className="flex min-w-0 flex-1 items-start gap-2 leading-relaxed">
          <ShieldIcon className="mt-0.5 h-4 w-4 shrink-0 text-teal-700" />
          <span>
            {anonymous
              ? "Anonymous uploads require scrubbing · Source stripped · Detected paths anonymized"
              : summary}
          </span>
        </span>
        {anonymous ? (
          <LockedPrivacyChange />
        ) : (
          <button
            ref={button}
            type="button"
            aria-expanded={expanded}
            aria-controls={id}
            aria-haspopup="dialog"
            disabled={disabled}
            data-testid="privacy-change"
            onClick={() => (expanded ? close() : setExpanded(true))}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1.5 text-sm font-medium text-teal-800 transition-colors hover:bg-teal-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Change
            <ChevronDownIcon className={`h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`} />
          </button>
        )}
      </div>
      {expanded && !anonymous && (
        <div
          ref={panel}
          id={id}
          role="dialog"
          aria-labelledby={`${id}-title`}
          tabIndex={-1}
          className="relative z-30 mx-4 mb-4 space-y-4 rounded-xl bg-white p-4 text-sm shadow-lg ring-1 ring-slate-200 outline-none sm:absolute sm:top-full sm:right-4 sm:mx-0 sm:mt-2 sm:mb-0 sm:w-96 sm:p-5"
        >
          <SectionTitle id={`${id}-title`}>Privacy</SectionTitle>
          <Segmented
            role="radio"
            label="Upload privacy"
            value={mode}
            onChange={(next) => onChange({ ...options, mode: next })}
            options={[
              { value: "scrub", label: "Scrubbed", testId: "mode-scrub" },
              { value: "unmodified", label: "Unmodified (private)", testId: "mode-unmodified" },
            ]}
          />
          {mode === "unmodified" ? (
            <p className="leading-relaxed text-slate-600">The trace is uploaded as-is and kept private.</p>
          ) : (
            <div className="space-y-4">
              <PrivacySwitch
                id={`${id}-source`}
                label="Strip source code"
                description="Remove embedded Python source from the trace"
                checked={options.stripSourceCode}
                onChange={(checked) => onChange({ ...options, stripSourceCode: checked })}
                testId="strip-source"
              />
              <PrivacySwitch
                id={`${id}-paths`}
                label="Anonymize paths"
                description="Replace project, library and home folders in file paths with short names like <project>/"
                checked={options.anonymize}
                onChange={(checked) => onChange({ ...options, anonymize: checked })}
                testId="anonymize-paths"
              />
            </div>
          )}
          <p className="border-t border-slate-100 pt-4 text-xs leading-relaxed text-slate-500">
            Print and log output, function arguments, return values, variables, exception messages and custom
            events are not scrubbed.
          </p>
        </div>
      )}
    </div>
  );
}

function LockedPrivacyChange() {
  const id = useId();
  const [visible, setVisible] = useState(false);
  return (
    <span
      className="relative shrink-0"
      onPointerEnter={() => setVisible(true)}
      onPointerLeave={() => setVisible(false)}
    >
      <button
        type="button"
        data-testid="privacy-change"
        aria-disabled="true"
        aria-describedby={id}
        onFocus={() => setVisible(true)}
        onBlur={() => setVisible(false)}
        onClick={(event) => {
          event.currentTarget.focus();
          setVisible(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") setVisible(false);
        }}
        className="inline-flex cursor-help items-center gap-1 rounded-md px-1.5 py-1.5 text-sm font-medium text-slate-500 focus-visible:outline-2 focus-visible:outline-teal-600"
      >
        Change
        <ChevronDownIcon className="h-4 w-4" />
      </button>
      <span
        id={id}
        role="tooltip"
        hidden={!visible}
        className="absolute right-0 bottom-full z-30 w-60 max-w-[75vw] pb-2"
      >
        <span className="block rounded-lg bg-slate-900 px-3 py-2 text-sm leading-5 text-white shadow-lg">
          Sign in for free to change privacy settings. Print and log output, function arguments, return
          values, variables, exception messages and custom events are not scrubbed.
        </span>
      </span>
    </span>
  );
}

function PrivacySwitch({
  id,
  label,
  description,
  checked,
  onChange,
  testId,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  onChange(checked: boolean): void;
  testId: string;
}) {
  return (
    <label className="block cursor-pointer space-y-1">
      <span className="flex items-center justify-between gap-3">
        <span id={id} className="text-sm font-medium text-slate-900">
          {label}
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-labelledby={id}
          aria-checked={checked}
          checked={checked}
          onChange={(event) => onChange(event.currentTarget.checked)}
          data-testid={testId}
          className="relative h-6 w-10 shrink-0 cursor-pointer appearance-none rounded-full bg-slate-200 transition-colors before:absolute before:top-0.5 before:left-0.5 before:h-5 before:w-5 before:rounded-full before:bg-white before:shadow-sm before:transition-transform checked:bg-teal-700 checked:before:translate-x-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 disabled:cursor-not-allowed"
        />
      </span>
      <span className="block text-sm leading-relaxed text-slate-500">{description}</span>
    </label>
  );
}

import type { PrepareOptions } from "@vt/contracts";

export type PrivacyMode = "scrub" | "unmodified";
export interface PrivacyOptions {
  mode: PrivacyMode;
  stripSourceCode: boolean;
  anonymize: boolean;
}

export const DEFAULT_PRIVACY_OPTIONS: PrivacyOptions = {
  mode: "scrub",
  stripSourceCode: true,
  anonymize: true,
};

/** Builds scrubber options from the privacy choices. */
export function buildPrepareOptions(
  mode: PrivacyMode,
  stripSourceCode: boolean,
  anonymize: boolean,
): PrepareOptions {
  if (mode === "unmodified") return { scrub: false };
  return { scrub: true, stripSourceCode, anonymizePaths: anonymize };
}

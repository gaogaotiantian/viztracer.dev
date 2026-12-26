import type { PrepareOptions } from "@vt/contracts";

export const ANONYMIZED_PREFIX = "<project>/";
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

/** Builds scrubber options from the privacy choices and the trace's detected common prefix. */
export function buildPrepareOptions(
  mode: PrivacyMode,
  stripSourceCode: boolean,
  anonymize: boolean,
  detectedPrefix: string | null,
): PrepareOptions {
  if (mode === "unmodified") return { scrub: false };
  return {
    scrub: true,
    stripSourceCode,
    ...(anonymize && detectedPrefix
      ? { anonymizePathPrefix: { from: detectedPrefix, to: ANONYMIZED_PREFIX } }
      : {}),
  };
}

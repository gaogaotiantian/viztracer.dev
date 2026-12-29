import { type InspectResult, type MeResponse, TIER_LIMITS, type TraceItem } from "@vt/contracts";

export function inspectResult(overrides: Partial<InspectResult> = {}): InspectResult {
  return {
    isGzipped: false,
    originalBytes: 2048,
    decompressedBytes: 2048,
    viztracerVersion: "2.0.0",
    hasLegacyTopLevelKeys: false,
    scrubSupported: true,
    overflow: false,
    eventCount: 10,
    durationMs: 5,
    processCount: 1,
    threadCount: 1,
    hasSourceCode: true,
    sourceFileCount: 2,
    sourceCodeBytes: 300,
    detectedPathPrefix: "/home/alice/proj/",
    sensitiveCounts: { funcArgs: 1, returnValue: 1, print: 1, logging: 0, audit: 0 },
    wasmWarning: false,
    ...overrides,
  };
}

export const anonMe: MeResponse = {
  user: null,
  limits: TIER_LIMITS.anonymous,
  usage: { usedBytes: 0, traceCount: 0, dailyUploadsUsed: 0 },
  token: null,
};

function meWith(isAdmin: boolean): MeResponse {
  return {
    user: {
      id: "user_1",
      name: "Alice",
      email: "alice@example.com",
      image: null,
      isAdmin,
      status: "active",
      tier: "free",
      tierSource: null,
      tierVerifiedAt: null,
      githubLinked: false,
    },
    limits: TIER_LIMITS.free,
    usage: { usedBytes: 0, traceCount: 0, dailyUploadsUsed: 0 },
    token: null,
  };
}

export const userMe: MeResponse = meWith(false);

export const adminMe: MeResponse = meWith(true);

export function traceItem(overrides: Partial<TraceItem> = {}): TraceItem {
  return {
    id: "tr_01J000000000000000000000",
    title: "trace",
    description: "",
    tags: [],
    visibility: "private",
    shareUrl: null,
    compressedBytes: 1000,
    hasSourceCode: true,
    isScrubbed: false,
    summary: {},
    expiresAt: Date.now() + 86_400_000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

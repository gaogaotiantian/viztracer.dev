import { z } from "zod";
import {
  API_TOKEN_DEFAULT_EXPIRY_DAYS,
  API_TOKEN_MAX_EXPIRY_DAYS,
  normalizeUserTier,
  type TierLimits,
  USER_TIERS,
} from "./limits";

// ---------------------------------------------------------------------------------------------------------------
// PLAN §12.2 — API request & response DTOs (Zod 4 syntax)
// ---------------------------------------------------------------------------------------------------------------

export const TraceSummaryMetaSchema = z.object({
  eventCount: z.number().int().nonnegative().max(500_000_000).optional(),
  durationMs: z.number().nonnegative().max(86_400_000).optional(),
  processCount: z.number().int().nonnegative().max(100_000).optional(),
  threadCount: z.number().int().nonnegative().max(100_000).optional(),
  viztracerVersion: z
    .string()
    .regex(/^[0-9a-zA-Z._+-]{1,32}$/)
    .nullable()
    .optional(),
  overflow: z.boolean().optional(),
});
export type TraceSummaryMeta = z.infer<typeof TraceSummaryMetaSchema>;

export const VisibilitySchema = z.enum(["private", "unlisted_link"]);
export type Visibility = z.infer<typeof VisibilitySchema>;

export const UploadHeaderMetaSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(""),
  tags: z.array(z.string().trim().min(1).max(24)).max(10).default([]),
  hasSourceCode: z.boolean(),
  isScrubbed: z.boolean(),
  summary: TraceSummaryMetaSchema.default({}),
});
export type UploadHeaderMeta = z.infer<typeof UploadHeaderMetaSchema>;
export type UploadHeaderMetaInput = z.input<typeof UploadHeaderMetaSchema>;

export const UserStatusSchema = z.enum(["active", "suspended", "deleting"]);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const UserTierSchema = z.enum(USER_TIERS);
/**
 * A tier as it appears in a response. A browser bundle or client older than the API may meet a tier it does not know;
 * it reads it as Free (the limits always come from the server) instead of failing to load the account.
 */
export const ResponseTierSchema = z.string().transform(normalizeUserTier);

/** Where a tier comes from (PLAN §14.7). `paddle` arrives later; the column is plain text. */
export const EntitlementSourceSchema = z.enum(["github_sponsors", "manual"]);
export type EntitlementSource = z.infer<typeof EntitlementSourceSchema>;
export const EntitlementStatusSchema = z.enum(["active", "ended"]);
export type EntitlementStatus = z.infer<typeof EntitlementStatusSchema>;

export const UserProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.email(),
  image: z.string().nullable(),
  isAdmin: z.boolean(), // derived strictly from ADMIN_USER_IDS env allowlist
  status: UserStatusSchema,
  /** Clients must accept tier names they do not know (more tiers may be added). */
  tier: ResponseTierSchema,
  /** What currently grants a paid tier; null on Free (and for a source this client does not know). */
  tierSource: EntitlementSourceSchema.nullable().catch(null),
  /** When that grant was last confirmed; null on Free. */
  tierVerifiedAt: z.number().int().nullable(),
  /** Whether a GitHub identity is linked (needed for Pro through GitHub Sponsors). */
  githubLinked: z.boolean(),
});
export type UserProfile = z.infer<typeof UserProfileSchema>;

export const UsageViewSchema = z.object({
  usedBytes: z.number().int().nonnegative(),
  traceCount: z.number().int().nonnegative(),
  dailyUploadsUsed: z.number().int().nonnegative(),
});
export type UsageView = z.infer<typeof UsageViewSchema>;

export const TierLimitsSchema = z.object({
  maxRawBytes: z.number(),
  maxCompressedBytes: z.number(),
  maxUploadsPerDay: z.number(),
  maxStoredTraces: z.number().nullable(),
  maxTotalBytes: z.number().nullable(),
  retentionDays: z.number().nullable(),
  defaultVisibility: VisibilitySchema,
  canSetPrivate: z.boolean(),
  canExtendExpiry: z.boolean(),
});

// ---- Personal Access Tokens (PLAN §14.5) ----

export const ApiTokenScopeSchema = z.enum(["traces:read", "traces:write"]);
export type ApiTokenScope = z.infer<typeof ApiTokenScopeSchema>;

/** Write implies read: returns the stored form, `["traces:read"]` or `["traces:read", "traces:write"]`. */
export function normalizeApiTokenScopes(scopes: readonly ApiTokenScope[]): ApiTokenScope[] {
  return scopes.includes("traces:write") ? ["traces:read", "traces:write"] : ["traces:read"];
}

export const ApiTokenIdSchema = z.string().regex(/^tok_[0-9A-Z]{26}$/);

export const ApiTokenViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Last 4 characters of the secret, for display only. */
  tokenHint: z.string(),
  scopes: z.array(ApiTokenScopeSchema),
  expiresAt: z.number().int(),
  /** Coarse: refreshed at most once per hour. */
  lastUsedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
});
export type ApiTokenView = z.infer<typeof ApiTokenViewSchema>;

/** Control characters (incl. tab, newline, ESC), Unicode line separators and bidirectional-override characters. */
const UNSAFE_NAME_CHARS = /[\p{Cc}\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;

// Shown in Settings and printed by CLIs, so it must not carry terminal escapes or reorder surrounding text.
export const ApiTokenNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((s) => !UNSAFE_NAME_CHARS.test(s), "Name contains control or text-direction characters");

export const CreateApiTokenRequestSchema = z.object({
  /**
   * The account the page is showing. The server refuses to create the token if the session belongs to a different
   * account (signed in as someone else in another tab), so a secret is never issued for an unexpected account.
   */
  userId: z.string().min(1).max(128),
  name: ApiTokenNameSchema,
  scopes: z
    .array(ApiTokenScopeSchema)
    .min(1)
    .max(2)
    .refine((s) => new Set(s).size === s.length, "Duplicate scope"),
  expiresInDays: z
    .number()
    .int()
    .min(1)
    .max(API_TOKEN_MAX_EXPIRY_DAYS)
    .default(API_TOKEN_DEFAULT_EXPIRY_DAYS),
});
export type CreateApiTokenRequest = z.infer<typeof CreateApiTokenRequestSchema>;
export type CreateApiTokenRequestInput = z.input<typeof CreateApiTokenRequestSchema>;

/** `POST /api/v1/tokens` → 201. `secret` (`vt_pat_…`) is returned exactly once and never stored. */
export const CreateApiTokenResponseSchema = z.object({ token: ApiTokenViewSchema, secret: z.string() });
export type CreateApiTokenResponse = z.infer<typeof CreateApiTokenResponseSchema>;

// ---------------------------------------------------------------------------------------------------------------
// CLI browser login: OAuth device flow (PLAN §14.6). It ends in an ordinary access token.
// ---------------------------------------------------------------------------------------------------------------

/** `POST /api/v1/device/code` (CLI). `scope` is what the user is asked to approve; write implies read. */
// Strict: a misspelt field (`scopes`) must fail, not silently fall back to the write default.
export const DeviceCodeRequestSchema = z.strictObject({ scope: ApiTokenScopeSchema.default("traces:write") });
export type DeviceCodeRequestInput = z.input<typeof DeviceCodeRequestSchema>;

export const DeviceCodeResponseSchema = z.object({
  /** Secret: the CLI keeps it and polls with it. Never show it. */
  deviceCode: z.string(),
  /** Shown to the user, who types it at `verificationUri`. */
  userCode: z.string(),
  verificationUri: z.string(),
  /** Seconds until both codes expire. */
  expiresIn: z.number().int(),
  /** Minimum seconds between polls. */
  interval: z.number().int(),
});
export type DeviceCodeResponse = z.infer<typeof DeviceCodeResponseSchema>;

/** Internal: the body of the server-only redemption endpoint. */
export const DeviceRedeemBodySchema = z.object({ deviceCode: z.string().min(1).max(256) });

/** `POST /api/v1/device/token` (CLI poll). `name` labels the resulting token in Settings. */
export const DeviceTokenRequestSchema = DeviceRedeemBodySchema.extend({
  name: ApiTokenNameSchema.default("VizTracer CLI"),
});
export type DeviceTokenRequestInput = z.input<typeof DeviceTokenRequestSchema>;

/**
 * Always `200`. Keep polling on `authorization_pending`; on `slow_down` wait longer first. `expired_token`,
 * `access_denied` and `invalid_grant` (unknown or already used code) end the login. `complete` is returned once.
 */
export const DeviceTokenResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.enum(["authorization_pending", "slow_down", "expired_token", "access_denied", "invalid_grant"]),
  }),
  z.object({ status: z.literal("complete"), token: ApiTokenViewSchema, secret: z.string() }),
]);
export type DeviceTokenResponse = z.infer<typeof DeviceTokenResponseSchema>;

/**
 * Browser side (`/device` page): `userId` is the account the page shows (see `CreateApiTokenRequestSchema`). The code
 * is normalised, so `abcd-efgh` and `ABCDEFGH` are the same code.
 */
export const DeviceUserCodeRequestSchema = z.object({
  userId: z.string().min(1).max(128),
  userCode: z
    .string()
    .max(64)
    .transform((s) => s.toUpperCase().replace(/[^A-Z0-9]/g, ""))
    .pipe(z.string().length(8)),
});
export type DeviceUserCodeRequestInput = z.input<typeof DeviceUserCodeRequestSchema>;

/** `POST /api/v1/device/verify` → what the signed-in user is being asked to approve. */
export const DeviceVerifyResponseSchema = z.object({
  status: z.enum(["pending", "approved", "denied"]),
  scope: ApiTokenScopeSchema,
});
export type DeviceVerifyResponse = z.infer<typeof DeviceVerifyResponseSchema>;

/** `GET /api/v1/tokens` → 200. */
export const ListApiTokensResponseSchema = z.object({ items: z.array(ApiTokenViewSchema) });
export type ListApiTokensResponse = z.infer<typeof ListApiTokensResponseSchema>;

/** The token a request was authenticated with (`AuthContext.token`, `MeResponse.token`). */
export const AuthTokenInfoSchema = ApiTokenViewSchema.pick({
  id: true,
  name: true,
  scopes: true,
  expiresAt: true,
});
export type AuthTokenInfo = z.infer<typeof AuthTokenInfoSchema>;

export const MeResponseSchema = z.object({
  user: UserProfileSchema.nullable(),
  limits: z.custom<TierLimits>((v) => TierLimitsSchema.safeParse(v).success),
  usage: UsageViewSchema,
  /** Non-null only when the request was authenticated by a Personal Access Token. */
  token: AuthTokenInfoSchema.nullable(),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

export const TraceItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  visibility: VisibilitySchema,
  shareUrl: z.url().nullable(),
  compressedBytes: z.number().int().positive(),
  hasSourceCode: z.boolean(),
  isScrubbed: z.boolean(),
  summary: TraceSummaryMetaSchema,
  /** `null` = never expires (the owner is Pro). */
  expiresAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type TraceItem = z.infer<typeof TraceItemSchema>;

export const ListTracesQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  tag: z.string().trim().max(24).optional(),
  visibility: VisibilitySchema.optional(),
  sort: z.enum(["created_desc", "created_asc", "size_desc"]).default("created_desc"),
  cursor: z.string().max(128).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(25),
});
export type ListTracesQuery = z.infer<typeof ListTracesQuerySchema>;
export type ListTracesQueryInput = z.input<typeof ListTracesQuerySchema>;

export const ListTracesResponseSchema = z.object({
  items: z.array(TraceItemSchema),
  nextCursor: z.string().nullable(),
});
export type ListTracesResponse = z.infer<typeof ListTracesResponseSchema>;

export const PatchTraceRequestSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  tags: z.array(z.string().trim().min(1).max(24)).max(10).optional(),
  visibility: VisibilitySchema.optional(),
  extendExpiry: z.boolean().optional(),
});
export type PatchTraceRequest = z.infer<typeof PatchTraceRequestSchema>;

export const PublicTraceMetaSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  compressedBytes: z.number().int().positive(),
  hasSourceCode: z.boolean(),
  summary: TraceSummaryMetaSchema,
  expiresAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  hasDeleteToken: z.boolean(), // anonymous upload: whoever holds its delete token can remove it
});
export type PublicTraceMeta = z.infer<typeof PublicTraceMetaSchema>;

export const UploadResponseSchema = z.object({
  trace: TraceItemSchema,
  viewUrl: z.url(),
  shareUrl: z.url().nullable(),
  anonDeleteToken: z.string().nullable(), // shown once; passed back via X-Delete-Token header
});
export type UploadResponse = z.infer<typeof UploadResponseSchema>;

export const TicketResponseSchema = z.object({
  viewUrl: z.url(),
  downloadUrl: z.url(),
  expiresAt: z.number().int(),
});
export type TicketResponse = z.infer<typeof TicketResponseSchema>;

export const ReportReasonSchema = z.enum(["malware", "illegal", "doxxing", "copyright", "spam", "other"]);
export type ReportReason = z.infer<typeof ReportReasonSchema>;

export const CreateReportRequestSchema = z.object({
  reason: ReportReasonSchema,
  details: z.string().trim().max(1000).default(""),
  turnstileToken: z.string().min(1),
});
export type CreateReportRequest = z.infer<typeof CreateReportRequestSchema>;
export type CreateReportRequestInput = z.input<typeof CreateReportRequestSchema>;

export const QuarantineRequestSchema = z.object({ reason: z.string().trim().min(1).max(500) });
export type QuarantineRequest = z.infer<typeof QuarantineRequestSchema>;
export const TakedownRequestSchema = z.object({
  reason: z.string().trim().min(1).max(500),
  suspendOwner: z.boolean().default(false),
});
export type TakedownRequest = z.infer<typeof TakedownRequestSchema>;
export type TakedownRequestInput = z.input<typeof TakedownRequestSchema>;
export const DismissReportRequestSchema = z.object({ reason: z.string().trim().max(500).default("") });
export type DismissReportRequest = z.infer<typeof DismissReportRequestSchema>;
export type DismissReportRequestInput = z.input<typeof DismissReportRequestSchema>;
export const SuspendUserRequestSchema = z.object({
  suspended: z.boolean(),
  reason: z.string().trim().min(1).max(500),
});
export type SuspendUserRequest = z.infer<typeof SuspendUserRequestSchema>;

export const GuardrailModeSchema = z.enum(["auto", "force_on", "force_off"]);
export type GuardrailMode = z.infer<typeof GuardrailModeSchema>;
export const GuardrailUpdateRequestSchema = z.object({
  mode: GuardrailModeSchema,
  maxStorageGb: z.number().positive().max(100_000).optional(),
  maxDailyUploads: z.number().int().positive().max(10_000_000).optional(),
});
export type GuardrailUpdateRequest = z.infer<typeof GuardrailUpdateRequestSchema>;

export const TraceStateSchema = z.enum(["pending", "active", "quarantined", "deleted"]);
export type TraceState = z.infer<typeof TraceStateSchema>;
export const ReportStatusSchema = z.enum(["open", "dismissed", "quarantined", "taken_down"]);
export type ReportStatus = z.infer<typeof ReportStatusSchema>;

export const AbuseReportViewSchema = z.object({
  id: z.string(),
  traceId: z.string(),
  traceState: TraceStateSchema.nullable(),
  traceSha256: z.string().nullable(),
  traceOwnerId: z.string().nullable(),
  reason: z.string(),
  details: z.string(),
  status: ReportStatusSchema,
  createdAt: z.number().int(),
});
export type AbuseReportView = z.infer<typeof AbuseReportViewSchema>;

export const AdminOverviewResponseSchema = z.object({
  users: z.object({
    total: z.number().int(),
    new24h: z.number().int(),
    new7d: z.number().int(),
    new30d: z.number().int(),
  }),
  traces: z.object({
    active: z.number().int(),
    pending: z.number().int(),
    quarantined: z.number().int(),
    pendingPurge: z.number().int(),
  }),
  storage: z.object({
    totalBytes: z.number().int(),
    anonBytes: z.number().int(),
    registeredBytes: z.number().int(),
    /** Part of `registeredBytes` owned by Pro accounts; it does not count against the Upload Cost Guardrail. */
    proBytes: z.number().int(),
    maxBytes: z.number().int(),
  }),
  guardrail: z.object({
    mode: GuardrailModeSchema,
    tripped: z.boolean(),
    maxStorageGb: z.number(),
    maxDailyUploads: z.number().int(),
  }),
  topUsers: z.array(
    z.object({
      userId: z.string(),
      email: z.string(),
      usedBytes: z.number().int(),
      traceCount: z.number().int(),
      status: UserStatusSchema,
    }),
  ),
  analytics30d: z
    .array(
      z.object({
        day: z.string(),
        uploads: z.number().int(),
        views: z.number().int(),
        dau: z.number().int(),
        errors: z.number().int(),
      }),
    )
    .nullable(),
  lastReconcile: z.record(z.string(), z.unknown()).nullable(),
});
export type AdminOverviewResponse = z.infer<typeof AdminOverviewResponseSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Response shapes the plan describes in prose (§14.2) — frozen here so server and client agree.
// ---------------------------------------------------------------------------------------------------------------

/** `GET /api/v1/traces/:id` → 200. `viewCount` is null unless Analytics Engine data is available. */
export const GetTraceResponseSchema = z.object({
  trace: TraceItemSchema,
  viewCount: z.number().int().nonnegative().nullable(),
});
export type GetTraceResponse = z.infer<typeof GetTraceResponseSchema>;

/** `PATCH /api/v1/traces/:id` → 200. */
export const PatchTraceResponseSchema = z.object({ trace: TraceItemSchema });
export type PatchTraceResponse = z.infer<typeof PatchTraceResponseSchema>;

/** `POST /api/v1/traces/:id/share/rotate` → 200. */
export const RotateShareResponseSchema = z.object({ shareUrl: z.url() });
export type RotateShareResponse = z.infer<typeof RotateShareResponseSchema>;

/** `GET /api/v1/share/:shareToken` → 200. */
export const PublicShareResponseSchema = z.object({
  trace: PublicTraceMetaSchema,
  viewUrl: z.url(),
  downloadUrl: z.url(),
  expiresAt: z.number().int(),
});
export type PublicShareResponse = z.infer<typeof PublicShareResponseSchema>;

/** `POST /api/v1/share/:shareToken/report` → 201. */
export const CreateReportResponseSchema = z.object({ reportId: z.string() });
export type CreateReportResponse = z.infer<typeof CreateReportResponseSchema>;

/** `GET /api/v1/admin/reports` → 200. */
export const AdminReportsResponseSchema = z.object({ items: z.array(AbuseReportViewSchema) });
export type AdminReportsResponse = z.infer<typeof AdminReportsResponseSchema>;

/** Body of every admin mutation that the plan documents only as "→ 200" (quarantine/restore/takedown/dismiss/suspend). */
export const AdminActionResponseSchema = z.object({ ok: z.literal(true) });
export type AdminActionResponse = z.infer<typeof AdminActionResponseSchema>;

/** `POST /api/v1/admin/guardrail` → 200 (the resulting guardrail block of the overview). */
export const GuardrailUpdateResponseSchema = z.object({
  guardrail: AdminOverviewResponseSchema.shape.guardrail,
});
export type GuardrailUpdateResponse = z.infer<typeof GuardrailUpdateResponseSchema>;

// ---- Entitlements (PLAN §14.7) ----

export const EntitlementIdSchema = z.string().regex(/^ent_[0-9A-Z]{26}$/);

export const EntitlementViewSchema = z.object({
  id: z.string(),
  source: z.string(),
  tier: z.string(),
  status: z.string(),
  /** Manual grants: optional end. Null = open-ended. */
  currentPeriodEnd: z.number().int().nullable(),
  lastVerifiedAt: z.number().int(),
  createdAt: z.number().int(),
});
export type EntitlementView = z.infer<typeof EntitlementViewSchema>;

/** `POST /api/v1/me/entitlements/refresh` → 200. `unavailable`: the Sponsors source is not configured. */
export const RefreshEntitlementsResponseSchema = z.object({
  status: z.enum(["checked", "throttled", "unavailable"]),
  tier: ResponseTierSchema,
});
export type RefreshEntitlementsResponse = z.infer<typeof RefreshEntitlementsResponseSchema>;

/** `POST /api/v1/admin/users/:id/entitlements`. */
// Strict: an unknown field (say `expiresAt` instead of `days`) is refused, never silently turned into a permanent grant.
export const GrantEntitlementRequestSchema = z.strictObject({
  tier: z.literal("pro"),
  /** Days until the grant ends; omitted = until revoked. */
  days: z.number().int().min(1).max(3650).optional(),
  reason: z.string().trim().min(1).max(500),
});
export type GrantEntitlementRequest = z.infer<typeof GrantEntitlementRequestSchema>;

export const RevokeEntitlementRequestSchema = z.strictObject({ reason: z.string().trim().min(1).max(500) });
export type RevokeEntitlementRequest = z.infer<typeof RevokeEntitlementRequestSchema>;

/** `GET|POST /api/v1/admin/users/:id/entitlements` → the user's grants, newest first. */
export const AdminEntitlementsResponseSchema = z.object({
  tier: ResponseTierSchema,
  items: z.array(EntitlementViewSchema),
});
export type AdminEntitlementsResponse = z.infer<typeof AdminEntitlementsResponseSchema>;

/** Query for `GET /api/v1/admin/reports`. */
export const ListReportsQuerySchema = z.object({
  status: ReportStatusSchema.default("open"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListReportsQuery = z.infer<typeof ListReportsQuerySchema>;
export type ListReportsQueryInput = z.input<typeof ListReportsQuerySchema>;

/** Header-carried `anonDeleteToken`-style values and share tokens: base64url, 16 bytes → 22 chars. */
export const ShareTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
export const TraceIdSchema = z.string().regex(/^tr_[0-9A-Za-z_-]{10,32}$/);
